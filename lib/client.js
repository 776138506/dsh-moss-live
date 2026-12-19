window.__ModuleLoader__.load({
  id: 'dsh-realtime-assistant',
  factory: require => {
    const React = require('react');
    const { createElement: h, useEffect, useRef, useState, useSyncExternalStore } = React;
    const {
      Button, Tooltip, IconMicrophoneOutlineRegular, IconPauseOutlineRegular, IconCloseOutlineRegular,
    } = require('@deepseek-ai/dsh-client-ui-primitives/client');
    const PATH = '/dsh-realtime-assistant/v1/stream';
    const NAME = 'dsh-realtime-assistant';
    const CREDENTIAL_REF = 'DSH_MOSS_LIVE_API_KEY';

    const workletSource = `
      class Capture extends AudioWorkletProcessor {
        constructor() { super(); this.phase = 1; this.pcm = new Int16Array(512); this.used = 0; }
        process(inputs) {
          const input = inputs[0]?.[0];
          if (!input) return true;
          for (let i = 0; i < input.length; i++) {
            this.phase += 16000 / sampleRate;
            if (this.phase < 1) continue;
            this.phase -= 1;
            this.pcm[this.used++] = Math.max(-32768, Math.min(32767, Math.round(input[i] * 32767)));
            if (this.used === this.pcm.length) {
              const out = this.pcm.slice(); this.used = 0;
              this.port.postMessage(out.buffer, [out.buffer]);
            }
          }
          return true;
        }
      }
      class Playback extends AudioWorkletProcessor {
        constructor() {
          super(); this.queue = []; this.current = null; this.offset = 0;
          this.port.onmessage = event => {
            if (event.data.type === 'clear') { this.queue = []; this.current = null; this.offset = 0; return; }
            const pcm = new Int16Array(event.data.pcm);
            const samples = new Float32Array(pcm.length);
            for (let i = 0; i < pcm.length; i++) samples[i] = pcm[i] / 32768;
            this.queue.push({ samples, ...event.data });
          };
        }
        process(_inputs, outputs) {
          const output = outputs[0][0];
          for (let i = 0; i < output.length; i++) {
            while (this.current && this.offset >= this.current.samples.length) {
              const done = this.current;
              this.port.postMessage({ type: 'played', seq: done.seq, last: done.last,
                runId: done.runId, turnId: done.turnId, chunkId: done.chunkId,
                playedMs: done.samples.length / done.sampleRate * 1000 });
              this.current = null; this.offset = 0;
            }
            if (!this.current) {
              this.current = this.queue.shift() || null;
              if (!this.current) { output[i] = 0; continue; }
            }
            output[i] = this.current.samples[Math.floor(this.offset)] || 0;
            this.offset += this.current.sampleRate / sampleRate;
          }
          return true;
        }
      }
      registerProcessor('dsh-moss-capture', Capture);
      registerProcessor('dsh-moss-playback', Playback);
    `;

    const encode = bytes => {
      let binary = '';
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return btoa(binary);
    };
    const decode = text => {
      const binary = atob(text);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return bytes;
    };

    class BrowserCall {
      constructor(ctx, sessionId, changed) {
        this.ctx = ctx;
        this.sessionId = sessionId;
        this.changed = changed;
        this.phase = 'connecting';
        this.error = '';
        this.muted = false;
        this.recorded = '';
        this.transcripts = [];
        this.runs = new Map();
        this.lastTurns = new Map();
        this.endedRuns = new Set();
        this.activeRun = '';
        this.playedMs = new Map();
        this.closed = false;
        this.ending = false;
        this.audioSeq = 0;
        this.resources = [];
      }

      notify() { this.changed(); }
      send(message) {
        if (this.socket?.readyState === 1) this.socket.send(JSON.stringify(message));
      }

      async start() {
        try {
          const Audio = window.AudioContext || window.webkitAudioContext;
          if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia || !Audio || !window.AudioWorkletNode) {
            throw new Error('当前环境不支持安全麦克风采集与 AudioWorklet');
          }
          this.stream = await navigator.mediaDevices.getUserMedia({
            audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
          });
          this.audio = new Audio();
          await this.audio.resume();
          const url = URL.createObjectURL(new Blob([workletSource], { type: 'text/javascript' }));
          try { await this.audio.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
          this.player = new AudioWorkletNode(this.audio, 'dsh-moss-playback', {
            numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1],
          });
          this.player.connect(this.audio.destination);
          this.player.port.onmessage = event => this.played(event.data);
          const source = this.audio.createMediaStreamSource(this.stream);
          this.capture = new AudioWorkletNode(this.audio, 'dsh-moss-capture');
          source.connect(this.capture);
          this.captureSink = this.audio.createGain();
          this.captureSink.gain.value = 0;
          this.capture.connect(this.captureSink);
          this.captureSink.connect(this.audio.destination);
          this.capture.port.onmessage = event => {
            if (!this.muted) this.send({ t: 'audio', seq: ++this.audioSeq, data: encode(new Uint8Array(event.data)) });
          };
          this.socket = this.ctx.connection.openWebSocket(PATH);
          this.socket.addEventListener('open', () => this.send({ t: 'start', sessionId: this.sessionId }));
          this.socket.addEventListener('message', event => this.accept(event.data));
          this.socket.addEventListener('error', () => { this.error = '实时语音通道连接失败'; this.notify(); });
          this.socket.addEventListener('close', () => this.finish());
        } catch (error) {
          this.error = error?.name === 'NotAllowedError' ? '请允许使用麦克风后重试' : String(error?.message || '无法开始通话');
          this.phase = 'failed';
          this.closed = true;
          this.cleanup();
          this.notify();
        }
      }

      accept(raw) {
        if (typeof raw !== 'string') return;
        let message;
        try { message = JSON.parse(raw); } catch { return; }
        if (message.t === 'ready') {
          this.phase = 'listening';
        } else if (message.t === 'status') {
          this.phase = message.phase || this.phase;
        } else if (message.t === 'transcript') {
          const key = message.user ? `u:${message.turn}` : `a:${message.reply || message.turn}`;
          const found = this.transcripts.find(item => item.key === key);
          if (found) { found.text = message.text; found.cut = message.cut === true; }
          else this.transcripts.push({ key, user: message.user === true, text: message.text, cut: message.cut === true });
          this.transcripts = this.transcripts.slice(-100);
        } else if (message.t === 'audio') {
          const run = this.runs.get(message.runId) || { pending: 0 };
          run.pending++;
          this.runs.set(message.runId, run);
          this.lastTurns.set(message.runId, message.turnId);
          this.activeRun = message.runId;
          const bytes = decode(message.data);
          this.player.port.postMessage({ pcm: bytes.buffer, seq: message.seq, last: message.last,
            runId: message.runId, turnId: message.turnId, chunkId: message.chunkId,
            sampleRate: message.sampleRate }, [bytes.buffer]);
        } else if (message.t === 'audioEnd') {
          this.endedRuns.add(message.runId);
          this.completeRun(message.runId);
        } else if (message.t === 'stop') {
          this.player.port.postMessage({ type: 'clear' });
          this.runs.delete(message.runId);
          this.endedRuns.delete(message.runId);
          this.phase = 'listening';
        } else if (message.t === 'delegation') {
          this.phase = 'delegating';
        } else if (message.t === 'recorded') {
          this.recorded = message.status === 'appended' || message.status === 'duplicate' ? '已保存到当前会话' : '没有可保存的对话';
        } else if (message.t === 'recordFailure') {
          this.recorded = `会话记录保存失败：${message.message}`;
        } else if (message.t === 'failure') {
          this.error = message.message;
          if (message.fatal) this.phase = 'failed';
        }
        this.notify();
      }

      played(event) {
        if (event.type !== 'played') return;
        this.playedMs.set(event.runId, (this.playedMs.get(event.runId) || 0) + event.playedMs);
        if (event.last) this.send({ t: 'played', runId: event.runId, turnId: event.turnId, chunkId: event.chunkId });
        const run = this.runs.get(event.runId);
        if (run) run.pending = Math.max(0, run.pending - 1);
        this.completeRun(event.runId);
      }

      completeRun(runId) {
        if (!this.endedRuns.has(runId) || (this.runs.get(runId)?.pending || 0) > 0) return;
        const run = this.lastTurns.get(runId);
        if (run) this.send({ t: 'playedRun', runId, turnId: run });
        this.endedRuns.delete(runId);
        this.runs.delete(runId);
        this.lastTurns.delete(runId);
        this.playedMs.delete(runId);
        if (this.activeRun === runId) this.activeRun = '';
        this.notify();
      }

      mute() {
        this.muted = !this.muted;
        this.send({ t: 'mute', muted: this.muted });
        this.notify();
      }

      interrupt() {
        if (!this.activeRun) return;
        const turnId = this.lastTurns?.get(this.activeRun);
        if (!turnId) return;
        this.player.port.postMessage({ type: 'clear' });
        this.send({ t: 'interrupt', runId: this.activeRun, turnId, playedAudioMs: this.playedMs.get(this.activeRun) || 0 });
        this.runs.delete(this.activeRun);
        this.endedRuns.delete(this.activeRun);
        this.phase = 'listening';
        this.notify();
      }

      end() {
        if (this.closed || this.ending) return;
        this.ending = true;
        this.phase = 'ending';
        this.send({ t: 'end' });
        this.cleanup();
        this.endTimer = setTimeout(() => this.socket?.close(1000, 'record timeout'), 5000);
        this.notify();
      }

      finish() {
        if (this.closed) return;
        this.closed = true;
        this.phase = this.error ? 'failed' : 'ended';
        this.cleanup();
        this.notify();
      }

      cleanup() {
        clearTimeout(this.endTimer);
        try { this.capture?.disconnect(); } catch {}
        try { this.captureSink?.disconnect(); } catch {}
        try { this.player?.disconnect(); } catch {}
        for (const track of this.stream?.getTracks() || []) track.stop();
        this.audio?.close().catch(() => {});
      }
    }

    const button = (label, onClick, disabled = false, primary = false) => h('button', {
      type: 'button', onClick, disabled,
      style: { minHeight: 36, padding: '7px 12px', borderRadius: 9, border: '1px solid var(--dsw-alias-border-l2, #cbd5e1)',
        background: primary ? 'var(--dsw-alias-brand-primary, #4b67b4)' : 'var(--dsw-alias-bg-layer-1, #fff)',
        color: primary ? 'white' : 'var(--dsw-alias-label-primary, #1b2434)', cursor: disabled ? 'not-allowed' : 'pointer' },
    }, label);

    const voiceFields = [
      { path: ['voice', 'mossVoiceName'], legacyPath: ['conversation', 'mossVoiceName'], label: 'MOSS 音色', type: 'select', options: [
        { value: '', label: '服务默认' },
        { value: '8ac41d85-3ba0-4e79-ba6e-a19edf06b226', label: '旁白・笃行' },
        { value: 'fbd70f03-779c-478d-b20d-4da2541c3da1', label: '英伦低音长官' },
        { value: '806c9695-6160-404e-8722-4f788d935af3', label: '轻快灵动女声' },
        { value: 'faf7f550-0627-4fc6-8db0-d3bfdad49358', label: '经验女教师' },
        { value: '2c0f7740-d9d6-4b1c-a322-3a8c7fcaf97a', label: '悟空师傅' },
        { value: '8d85572c-a662-4d4b-b73f-9c5e7332bfc0', label: '正气女警官' },
        { value: 'f80b6698-0066-430b-88a0-f0fb8796db34', label: '明太祖' },
        { value: '4511d086-a27b-471c-b111-29e7d1020b70', label: '娱乐圈经典旁白' },
        { value: '35c95986-374d-4d5d-bf2a-ab8eb338cd18', label: '桂花婆婆' },
      ] },
    ];
    const advancedGroups = [
      { title: '人设', fields: [
        { path: ['persona', 'name'], label: '助手名称' },
        { path: ['persona', 'aliases'], label: '助手别名' },
        { path: ['persona', 'prompt'], label: '人设与身份描述', type: 'textarea' },
      ] },
      { title: '对话', fields: [
        { path: ['conversation', 'instructions'], label: '回答规则', type: 'textarea' },
        { path: ['conversation', 'scenarioPreset'], label: '接话策略', type: 'select', options: [
          { value: 'cautious', label: '谨慎' }, { value: 'normal', label: '默认' }, { value: 'eager', label: '积极' },
        ] },
        { path: ['conversation', 'scenarioDescription'], label: '场景描述', type: 'textarea' },
        { path: ['conversation', 'replyLanguage'], label: '回复语言', type: 'select', options: [
          { value: 'auto', label: '自动' }, { value: 'zh', label: '中文' }, { value: 'en', label: '英语' },
          { value: 'ja', label: '日语' }, { value: 'ko', label: '韩语' }, { value: 'de', label: '德语' },
          { value: 'fr', label: '法语' }, { value: 'es', label: '西班牙语' }, { value: 'ru', label: '俄语' },
          { value: 'it', label: '意大利语' }, { value: 'pt', label: '葡萄牙语' }, { value: 'tr', label: '土耳其语' },
          { value: 'el', label: '希腊语' }, { value: 'id', label: '印度尼西亚语' }, { value: 'ms', label: '马来语' },
        ] },
      ] },
    ];
    const developerFields = [
      { path: ['developer', 'mossEndpoint'], legacyPath: ['developer', 'endpoint'], label: 'MOSS WSS' },
      { path: ['developer', 'mossModel'], legacyPath: ['developer', 'model'], label: 'MOSS 模型' },
      { path: ['developer', 'memoryScope'], legacyPath: ['conversation', 'memoryScope'], label: '记忆范围', type: 'select', options: [
        { value: 'session', label: '本次会话' }, { value: 'user', label: '同一终端用户' },
      ] },
      { path: ['developer', 'speed'], label: '语速', type: 'number', min: 0.5, max: 1.5, step: 0.05 },
      { path: ['developer', 'volumeDb'], label: '输出音量（dB）', type: 'number', min: -20, max: 16, step: 1 },
      { path: ['developer', 'idleTimeoutS'], label: '待机秒数', type: 'number', min: 0, max: 60, step: 1 },
      { path: ['developer', 'wakePolicy'], label: '待机唤醒策略', type: 'select', options: [
        { value: 'speech', label: '语音' }, { value: 'speech_and_vision', label: '语音和视频' }, { value: 'none', label: '关闭' },
      ] },
      { path: ['developer', 'delegation'], label: '后台委派', type: 'select', options: [
        { value: 'none', label: '关闭' }, { value: 'client', label: '本地 DSH Go' }, { value: 'server', label: 'MOSS 平台沙箱' },
      ] },
      { path: ['developer', 'outputRate'], label: 'PCM16 输出采样率', type: 'select', numeric: true, options: [16000, 24000, 48000] },
      { path: ['developer', 'deliveryLeadMs'], label: '音频提前发送（毫秒）', type: 'number', min: 0, max: 10000, step: 100 },
    ];
    const editableFields = [...voiceFields, ...advancedGroups.flatMap(group => group.fields), ...developerFields,
      { path: ['enabled'], type: 'checkbox' }];
    const clone = value => JSON.parse(JSON.stringify(value || {}));
    const read = (value, path) => path.reduce((node, key) => node?.[key], value);
    const write = (value, path, next) => {
      const copy = clone(value);
      let node = copy;
      for (const key of path.slice(0, -1)) node = node[key] ||= {};
      node[path[path.length - 1]] = next;
      return copy;
    };
    const fieldValue = (draft, spec) => {
      const stored = read(draft, spec.path);
      return stored === undefined && spec.legacyPath ? read(draft, spec.legacyPath) : stored;
    };
    const inputStyle = { width: '100%', boxSizing: 'border-box', padding: '8px 10px', borderRadius: 7,
      border: '1px solid var(--dsw-alias-border-l2, #cbd5e1)', background: 'var(--dsw-alias-bg-layer-1, #fff)',
      color: 'var(--dsw-alias-label-primary, #1b2434)' };

    function SettingsField({ spec, draft, disabled, changed }) {
      const value = fieldValue(draft, spec);
      const label = h('label', { style: { display: 'block', marginBottom: 5, fontSize: 13 } }, spec.label);
      const onChange = event => changed(spec.path, spec.type === 'number' || spec.numeric ? Number(event.target.value) : event.target.value);
      let input;
      if (spec.type === 'select') input = h('select', { value, disabled, onChange, style: inputStyle },
        spec.options.map(option => {
          const item = typeof option === 'object' ? option : { value: option, label: String(option) };
          return h('option', { key: item.value, value: item.value }, item.label);
        }));
      else if (spec.type === 'textarea') input = h('textarea', { value: value || '', disabled, onChange, rows: 4, style: inputStyle });
      else input = h('input', { type: spec.type === 'number' ? 'number' : 'text', value: value ?? '', disabled,
        min: spec.min, max: spec.max, step: spec.step, onChange, style: inputStyle });
      return h('div', null, label, input);
    }

    function RealtimeSettings() {
      const storeRef = useRef(null);
      if (!storeRef.current) {
        const form = panelContext.configForms.get(NAME);
        storeRef.current = { form, subscribe: listener => form.subscribe(listener), snapshot: () => form.getSnapshot() };
      }
      const store = storeRef.current;
      const snapshot = useSyncExternalStore(store.subscribe, store.snapshot);
      const [draft, setDraft] = useState(null);
      const [revision, setRevision] = useState();
      const [apiKey, setApiKey] = useState('');
      const [keyConfigured, setKeyConfigured] = useState(false);
      const [saving, setSaving] = useState(false);
      const [notice, setNotice] = useState('');
      useEffect(() => { panelContext.configForms.describe().ensure(); }, []);
      useEffect(() => {
        if (snapshot.status === 'ready' && snapshot.revision !== revision) {
          setDraft(clone(snapshot.value));
          setRevision(snapshot.revision);
        }
      }, [snapshot.status, snapshot.revision, revision]);
      useEffect(() => {
        let active = true;
        panelContext.remote.credentials.describe([CREDENTIAL_REF]).then(response => {
          if (active && response.ok) setKeyConfigured(response.value[CREDENTIAL_REF]?.configured === true);
        }).catch(() => {});
        return () => { active = false; };
      }, []);
      if (snapshot.status !== 'ready' || !draft) return h('p', { role: 'status' }, '正在读取实时语音设置…');
      const changed = (path, value) => {
        setDraft(current => write(current, path, value));
        setNotice('');
      };
      const discard = () => { setDraft(clone(snapshot.value)); setApiKey(''); setNotice(''); };
      const save = async () => {
        setSaving(true); setNotice('');
        try {
          const ops = editableFields.flatMap(({ path }) => {
            const value = read(draft, path);
            return JSON.stringify(value) === JSON.stringify(read(snapshot.value, path)) ? [] : [{ op: 'set', path, value }];
          });
          if (ops.length && !await store.form.mutate(ops, snapshot.revision)) throw new Error('配置未被 Host 接受');
          if (apiKey.trim()) {
            const response = await panelContext.remote.credentials.set(CREDENTIAL_REF, apiKey.trim());
            if (response?.ok === false) throw new Error('凭据未被 Host 接受');
            setApiKey(''); setKeyConfigured(true);
          }
          setNotice('已保存');
        } catch { setNotice('保存失败，请检查输入和 Host 权限后重试'); }
        finally { setSaving(false); }
      };
      const section = (title, fields) => h('section', { style: { display: 'grid', gap: 12, marginBottom: 20 } },
        title ? h('h3', { style: { margin: 0 } }, title) : null,
        fields.map(spec => h(SettingsField, {
          key: spec.path.join('.'), spec, draft, disabled: saving || !snapshot.writable, changed,
        })));
      return h('div', { style: { maxWidth: 720, paddingBottom: 24 } },
        h('label', { style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 20 } },
          h('input', { type: 'checkbox', checked: draft.enabled === true, disabled: saving || !snapshot.writable,
            onChange: event => changed(['enabled'], event.target.checked) }), '启用实时通话'),
        h('section', { style: { display: 'grid', gap: 8, marginBottom: 20 } }, h('h3', { style: { margin: 0 } }, '模型凭据'),
          h('label', { htmlFor: 'dsh-realtime-assistant-key' }, `API Key（${keyConfigured ? '已配置' : '未配置'}）`),
          h('input', { id: 'dsh-realtime-assistant-key', type: 'password', autoComplete: 'new-password', value: apiKey,
            disabled: saving || !snapshot.writable, onChange: event => { setApiKey(event.target.value); setNotice(''); },
            placeholder: keyConfigured ? '输入新 Key 可替换；留空保持不变' : '输入 API Key', style: inputStyle }),
          h('small', null, 'Key 仅写入 Host 凭据库，不会回显或发送到 App／浏览器。')),
        advancedGroups.map(group => h('div', { key: group.title }, section(group.title, group.fields))),
        section('音色', voiceFields),
        h('details', { style: { marginBottom: 20 } }, h('summary', { style: { cursor: 'pointer', marginBottom: 14 } }, '开发者设置'),
          section('', developerFields)),
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
          button(saving ? '保存中…' : '保存设置', save, saving || !snapshot.writable, true),
          button('放弃修改', discard, saving), h('span', { role: 'status' }, notice)));
    }

    function RealtimeHeaderAction({ sessionId }) {
      const call = useRef(null);
      const [, setVersion] = useState(0);
      const changed = () => setVersion(value => value + 1);
      const supported = typeof window !== 'undefined' && window.isSecureContext
        && !!navigator.mediaDevices?.getUserMedia && !!(window.AudioContext || window.webkitAudioContext) && !!window.AudioWorkletNode;
      useEffect(() => () => call.current?.end(), [sessionId]);
      const start = () => {
        call.current?.end();
        call.current = new BrowserCall(panelContext, sessionId, changed);
        changed();
        void call.current.start();
      };
      const active = call.current;
      const calling = active && !active.closed && !active.ending;
      const phase = active && ({ connecting: '正在请求麦克风权限并连接', listening: '正在聆听', thinking: '正在思考',
        paused: '已待机', delegating: '后台委派中', ending: '正在保存会话', ended: '通话已结束', failed: '通话失败' }[active.phase] || active.phase);
      const iconButton = (label, onClick, icon, disabled = false, pressed) => h(Tooltip, { label, side: 'bottom', delayMs: 500 },
        h(Button, { type: 'button', size: 'sm', variant: 'ghost', 'aria-label': label, 'aria-pressed': pressed,
          'data-dsh-realtime-assistant-control': '', disabled, onClick }, icon));
      const startLabel = !supported ? '当前环境不支持实时语音' : active?.error || active?.recorded || phase || '开始实时通话';
      return h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: 2 }, 'data-dsh-realtime-assistant': phase || 'idle' },
        !calling ? iconButton(startLabel, start, h(IconMicrophoneOutlineRegular, { size: 16 }), !supported) : null,
        calling ? iconButton(active.muted ? '取消静音' : '静音', () => active.mute(),
          h(IconMicrophoneOutlineRegular, { size: 16 }), false, active.muted) : null,
        calling ? iconButton('打断', () => active.interrupt(), h(IconPauseOutlineRegular, { size: 16 }), !active.activeRun) : null,
        calling ? iconButton('挂断并保存到当前会话', () => active.end(), h(IconCloseOutlineRegular, { size: 16 })) : null,
        h('span', { role: 'status', style: { position: 'absolute', width: 1, height: 1, overflow: 'hidden', clipPath: 'inset(50%)' } },
          active?.error || active?.recorded || phase || ''));
    }

    let panelContext;
    return {
      name: NAME,
      inject: ['slots', 'connection', 'configForms', 'remote', 'remote.credentials'],
      apply(ctx) {
        panelContext = ctx;
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: `${NAME}:settings`, order: 150, label: '实时语音',
        }, RealtimeSettings));
        ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities', id: `${NAME}:realtime`, order: -20, label: '实时语音',
        }, RealtimeHeaderAction));
      },
    };
  },
});
