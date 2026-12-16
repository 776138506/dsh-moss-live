window.__ModuleLoader__.load({
  id: 'dsh-moss-live',
  factory: require => {
    const React = require('react');
    const { createElement: h, useEffect, useRef, useState } = React;
    const PATH = '/dsh-moss-live/v1/stream';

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

    function RealtimePanel({ sessionId }) {
      const call = useRef(null);
      const [, setVersion] = useState(0);
      const changed = () => setVersion(value => value + 1);
      const supported = typeof window !== 'undefined' && window.isSecureContext
        && !!navigator.mediaDevices?.getUserMedia && !!(window.AudioContext || window.webkitAudioContext) && !!window.AudioWorkletNode;
      useEffect(() => () => call.current?.end(), [sessionId]);
      const start = () => {
        call.current?.end();
        call.current = new BrowserCall(panelContext, sessionId, changed);
        call.current.start();
      };
      const active = call.current;
      const calling = active && !active.closed && !active.ending;
      return h('div', { style: { display: 'grid', gap: 10, padding: '4px 0' } },
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
          !calling ? button('开始实时通话', start, !supported, true) : null,
          calling ? button(active.muted ? '取消静音' : '静音', () => active.mute()) : null,
          calling ? button('打断', () => active.interrupt(), !active.activeRun) : null,
          calling ? button('挂断', () => active.end()) : null),
        !supported ? h('div', { role: 'status' }, '当前环境缺少安全上下文、麦克风或 AudioWorklet，无法实时通话。') : null,
        active ? h('div', { role: 'status', style: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary, #64748b)' } },
          active.error || ({ connecting: '正在连接', listening: '正在聆听', thinking: '正在思考', paused: '已待机', delegating: '后台委派中', ending: '正在保存会话', ended: '通话已结束', failed: '通话失败' }[active.phase] || active.phase)) : null,
        active?.recorded ? h('div', { role: 'status', style: { fontSize: 12 } }, active.recorded) : null,
        active?.transcripts.length ? h('div', { 'aria-label': '本次通话转写', style: { display: 'grid', gap: 7, maxHeight: 300, overflow: 'auto' } },
          active.transcripts.map(item => h('div', { key: item.key, style: { fontSize: 13, lineHeight: 1.5 } },
            h('strong', null, item.user ? '你：' : '助手：'), item.text || '…', item.cut ? '（已打断）' : null))) : null);
    }

    let panelContext;
    return {
      name: 'dsh-moss-live',
      inject: ['slots', 'connection'],
      apply(ctx) {
        panelContext = ctx;
        ctx.slots.inject('conversation.session.panel.section', () => ctx.slots.register({
          name: 'conversation.session.panel.section', id: 'dsh-moss-live:realtime', order: 150, label: '实时语音',
        }, RealtimePanel));
      },
    };
  },
});
