import { EventEmitter } from 'node:events';
import WebSocket from 'ws';

export class MossLiveError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = 'MossLiveError';
    this.code = code;
  }
}

const deferred = () => {
  const result = Promise.withResolvers();
  result.promise.catch(() => {});
  return result;
};

async function connectSocket(url, headers) {
  const socket = new WebSocket(url, { headers, maxPayload: 16 * 1024 * 1024 });
  await new Promise((resolve, reject) => {
    const open = () => { socket.off('error', fail); resolve(); };
    const fail = error => { socket.off('open', open); reject(error); };
    socket.once('open', open);
    socket.once('error', fail);
  });
  return socket;
}

function endpointOf(options) {
  let url;
  try { url = new URL(options.endpoint); } catch { throw new MossLiveError('configuration', 'Invalid realtime endpoint'); }
  if (url.protocol !== 'wss:' || !url.hostname || url.hash || !options.model?.trim()) {
    throw new MossLiveError('configuration', 'A WSS endpoint and model are required');
  }
  url.searchParams.set('model', options.model.trim());
  if (options.memoryScope === 'user') {
    if (!options.userId?.trim()) throw new MossLiveError('configuration', 'user memory requires a stable user ID');
    url.searchParams.set('user', options.userId.trim());
  }
  return url;
}

function dataOf(packet) {
  try {
    const decoded = JSON.parse(String(packet));
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) throw new Error();
    return { action: String(decoded.action ?? ''), data: decoded.data && typeof decoded.data === 'object' ? decoded.data : {} };
  } catch {
    throw new MossLiveError('protocol', 'Invalid MOSS Live event');
  }
}

/** Host-only MOSS protocol. The API key never leaves this object. */
export class MossLiveConnection extends EventEmitter {
  constructor(options, apiKey, connector = connectSocket) {
    super();
    this.options = options;
    this.apiKey = apiKey.trim();
    this.connector = connector;
    this.socket = undefined;
    this.waiters = new Map();
    this.runs = new Map();
    this.replyText = new Map();
    this.context = undefined;
    this.sessionId = undefined;
    this.outputRate = options.outputRate;
    this.videoCodecs = [];
    this.videoSources = new Set();
    this.videoCodec = undefined;
    this.videoEnabled = { camera: false, screen: false };
    this.tagged = false;
    this.ready = false;
    this.muted = false;
    this.ending = undefined;
    this.closed = false;
    this.closeReceipt = deferred();
  }

  send(message) {
    if (!this.socket || this.ending || this.closed) return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }

  setDelegationBridge(bridge) {
    if (this.socket || this.ready) throw new MossLiveError('connection', 'Delegation must be configured before connecting');
    this.delegationBridge = bridge;
  }

  setVideoCapabilities(video) {
    if (this.socket || this.ready) throw new MossLiveError('connection', 'Video must be configured before connecting');
    const codecs = Array.isArray(video?.codecs) ? video.codecs : [];
    const sources = Array.isArray(video?.sources) ? video.sources : [];
    this.videoCodecs = [...new Set(codecs.filter(codec => ['h264', 'vp8', 'vp9'].includes(codec)))];
    this.videoSources = new Set(sources.filter(source => source === 'camera' || source === 'screen'));
  }

  async request(action, message, ack, timeoutMs = 20000) {
    const waiter = deferred();
    this.waiters.set(ack, waiter);
    const timer = setTimeout(() => {
      if (this.waiters.get(ack) !== waiter) return;
      this.waiters.delete(ack);
      waiter.reject(new MossLiveError('connection', `Timed out waiting for ${ack}`));
    }, timeoutMs);
    try {
      if (!this.send({ action, ...message })) throw new MossLiveError('connection', 'Realtime socket is not open');
      return await waiter.promise;
    } finally {
      clearTimeout(timer);
      this.waiters.delete(ack);
    }
  }

  async start() {
    if (this.ready) return;
    if (this.socket) throw new MossLiveError('connection', 'Realtime session is already starting');
    if (!this.apiKey) throw new MossLiveError('missing-key', 'API Key is not configured');
    if (/[\r\n]/.test(this.apiKey)) throw new MossLiveError('missing-key', 'API Key is invalid');
    const url = endpointOf(this.options);
    try {
      this.socket = await this.connector(url, { Authorization: `Bearer ${this.apiKey}` });
      this.socket.on('message', (packet, binary) => this.accept(packet, binary));
      this.socket.on('close', (code, reason) => this.disconnected(code, reason));
      this.socket.on('error', () => {});
      const attach = {
        session_id: null,
        ...(this.options.memoryScope === 'user' ? { memory_scope: 'user' } : {}),
        ...(this.options.delegation && this.options.delegation !== 'none'
          ? { delegation: { type: this.options.delegation } } : {}),
      };
      await this.request('attach_session', attach, 'session_attached');
      if (this.videoCodecs.length && this.videoSources.size) {
        this.send({ action: 'media.mode', binary_protocol: 'tagged-v1' });
        this.tagged = true;
      }
      if (this.options.voiceName?.trim()) {
        await this.request('change_voice', { voice_name: this.options.voiceName.trim() }, 'voice_changed');
      }
      await this.request('session.update', { session: this.options.session }, 'session.updated');
      const configured = await this.request('media.configure', {
        profile: 'standard',
        output_audio: { format: 'pcm16', sample_rate: this.options.outputRate },
        input_audio: { format: 'pcm16' },
        playback: 'client',
        ...(this.tagged ? { video: { stream: { codecs: this.videoCodecs } } } : {}),
      }, 'media.configured');
      const negotiated = configured?.output_audio?.sample_rate;
      if ([16000, 24000, 48000].includes(negotiated)) this.outputRate = negotiated;
      const videoCodec = configured?.video?.stream?.codec;
      if (this.videoCodecs.includes(videoCodec)) this.videoCodec = videoCodec;
      const output = {};
      if (this.options.output?.volumeDb !== undefined && this.options.output.volumeDb !== 0) {
        output.volume_db = this.options.output.volumeDb;
      }
      if (this.options.output?.speed !== undefined && this.options.output.speed !== 1) output.speed = this.options.output.speed;
      if (this.options.output?.deliveryLeadMs > 0) output.delivery_lead_ms = this.options.output.deliveryLeadMs;
      if (Object.keys(output).length) {
        await this.request('media.output.configure', output, 'media.output.configured');
      }
      this.ready = true;
      this.send({ action: 'mic_state', enabled: !this.muted });
      this.emit('ready', { sessionId: this.sessionId, sampleRate: this.outputRate, provider: 'moss_live', model: this.options.model,
        ...(this.tagged ? { video: { codec: this.videoCodec, sources: [...this.videoSources] } } : {}) });
      this.emit('status', { phase: 'listening' });
    } catch (error) {
      await this.end();
      if (error instanceof MossLiveError) throw error;
      const text = String(error?.message ?? error);
      throw new MossLiveError(/401|403|unauthorized/i.test(text) ? 'unauthorized' : 'connection', 'Could not start realtime session');
    }
  }

  accept(packet, binary = Buffer.isBuffer(packet) || packet instanceof Uint8Array) {
    if (this.closed) return;
    try {
      if (binary) {
        const bytes = Buffer.isBuffer(packet) ? packet : Buffer.from(packet);
        if (!this.ending) this.acceptAudio(bytes);
        return;
      }
      const { action, data } = dataOf(packet);
      this.acceptEvent(action, data);
    } catch (error) {
      this.emit('failure', error instanceof MossLiveError ? error : new MossLiveError('protocol'), true);
    }
  }

  acceptEvent(action, data) {
    if (this.ending && action !== 'session.closed') return;
    if (this.delegationBridge) this.delegationBridge.handle({ action, data });
    const waiter = this.waiters.get(action);
    if (waiter) {
      this.waiters.delete(action);
      if (typeof data.error === 'string' && data.error) waiter.reject(new MossLiveError('configuration', data.error));
      else waiter.resolve(data);
    }
    const text = typeof data.text === 'string' ? data.text : '';
    const turn = String(data.turn ?? data.turn_id ?? '');
    const run = String(data.run_id ?? '');
    switch (action) {
      case 'session_attached':
        this.sessionId = typeof data.session_id === 'string' ? data.session_id : undefined;
        this.emit('session', { sessionId: this.sessionId });
        break;
      case 'input.transcript.updated':
      case 'input.transcript.done':
      case 'input.transcript.revised':
        this.emit('transcript', { text, user: true, turn, done: action !== 'input.transcript.updated' });
        break;
      case 'input.completed':
        this.emit('status', { phase: data.outcome === 'no_response' ? 'listening' : 'thinking' });
        break;
      case 'response.created':
      case 'response.audio.started':
        this.emit('status', { phase: 'thinking' });
        if (run && turn && !this.runs.has(run)) this.runs.set(run, { runId: run, turnId: turn, networkDone: false });
        break;
      case 'output.transcript.updated':
      case 'output.transcript.done':
        if (run) this.replyText.set(run, text);
        this.emit('transcript', { text, user: false, turn, reply: run, done: action === 'output.transcript.done' });
        break;
      case 'response.audio.context':
        if (run && turn && typeof data.chunk_id === 'string') {
          this.context = { runId: run, turnId: turn, chunkId: data.chunk_id };
          if (!this.runs.has(run)) this.runs.set(run, { runId: run, turnId: turn, networkDone: false });
        }
        break;
      case 'response.audio.done': {
        const playback = this.runs.get(run);
        if (playback) playback.networkDone = true;
        this.emit('audioEnd', { runId: run, turnId: turn });
        break;
      }
      case 'response.audio.stop':
        this.emit('stop', { runId: run, reason: 'interrupted' });
        break;
      case 'response.ended':
      case 'response.interrupted': {
        const cut = action === 'response.interrupted' || data.status !== 'completed';
        this.emit('transcript', {
          text: this.replyText.get(run) ?? '', user: false, turn, reply: run, done: true, final: true, cut,
        });
        if (!cut) this.emit('status', { phase: 'listening' });
        break;
      }
      case 'media.output.configured':
        this.emit('output', data);
        break;
      case 'session.paused':
        this.emit('status', { phase: 'paused' });
        break;
      case 'session.resumed':
        this.emit('status', { phase: 'listening' });
        break;
      case 'session.closed':
        this.closeReceipt.resolve(data);
        break;
      case 'error': {
        const detail = data.error && typeof data.error === 'object' && !Array.isArray(data.error) ? data.error : {};
        const rawCode = String(detail.code ?? data.code ?? (typeof data.error === 'string' ? data.error : 'server'));
        const code = rawCode.startsWith('tts_voice_reference_') ? 'configuration' : rawCode;
        const message = String(detail.message ?? data.message ?? (typeof data.error === 'string' ? data.error : rawCode));
        const pending = this.waiters.entries().next().value;
        if (pending) pending[1].reject(new MossLiveError(code, message));
        else this.emit('failure', new MossLiveError(code, message), false);
        break;
      }
      default:
        if (action.startsWith('session.delegation.') || action.startsWith('session.tool.')) {
          this.emit('delegation', { action, data });
        }
    }
  }

  acceptAudio(bytes) {
    const context = this.context;
    this.context = undefined;
    if (!context || !bytes.length) return;
    this.emit('audio', { ...context, bytes, sampleRate: this.outputRate });
  }

  sendAudio(bytes) {
    if (!this.ready || this.muted || this.ending || this.closed) return false;
    if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 65536 || bytes.length % 2) return false;
    const packet = this.tagged ? Buffer.concat([Buffer.from([0]), Buffer.from(bytes)]) : bytes;
    this.socket.send(packet, { binary: true });
    return true;
  }

  setVideoEnabled(source, enabled) {
    if (!this.ready || !this.videoCodec || !this.videoSources.has(source)) return false;
    const on = enabled === true;
    if (!this.send({ action: 'video.state', source, enabled: on })) return false;
    this.videoEnabled[source] = on;
    return true;
  }

  sendVideo(frame) {
    const source = frame?.source;
    const bytes = frame?.bytes;
    if (!this.ready || !this.videoCodec || this.videoEnabled[source] !== true || frame.codec !== this.videoCodec
      || !(bytes instanceof Uint8Array) || !bytes.length
      || !Number.isSafeInteger(frame.timestamp) || frame.timestamp < 0) return false;
    let flags = frame.keyframe === true ? 1 : 0;
    if (frame.first === false) flags |= 4;
    if (frame.last === false) flags |= 2;
    const packet = Buffer.allocUnsafe(10 + bytes.length);
    packet.writeUInt8(source === 'camera' ? 0x05 : 0x06, 0);
    packet.writeBigUInt64LE(BigInt(frame.timestamp), 1);
    packet.writeUInt8(flags, 9);
    packet.set(bytes, 10);
    this.socket.send(packet, { binary: true });
    return true;
  }

  playbackChunkCompleted(runId, turnId, chunkId) {
    return this.send({ action: 'playback.chunk.completed', run_id: runId, turn_id: turnId, chunk_id: chunkId });
  }

  playbackCompleted(runId, turnId) {
    return this.send({ action: 'playback.completed', run_id: runId, turn_id: turnId });
  }

  interrupt(runId, turnId, playedAudioMs = 0, reason = 'skipped') {
    const sent = this.send({
      action: 'playback.stopped', run_id: runId, turn_id: turnId,
      played_audio_ms: Math.max(0, Math.round(playedAudioMs)), reason,
    });
    this.emit('stop', { runId, reason });
    this.emit('status', { phase: 'listening' });
    return sent;
  }

  setMuted(muted) {
    this.muted = muted === true;
    if (this.ready) this.send({ action: 'mic_state', enabled: !this.muted });
  }

  disconnected(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this.closeReceipt.resolve({});
    const detail = String(reason ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 200).split(this.apiKey).join('[redacted]');
    const suffix = Number.isInteger(code) ? ` (${code}${detail ? `: ${detail}` : ''})` : (detail ? ` (${detail})` : '');
    const error = new MossLiveError('connection', `Realtime connection closed${suffix}`);
    for (const waiter of this.waiters.values()) waiter.reject(error);
    this.waiters.clear();
    if (!this.ending) this.emit('failure', error, true);
    this.emit('closed');
  }

  end() {
    return this.ending ??= (async () => {
      this.ready = false;
      const socket = this.socket;
      if (socket && !this.closed) {
        try {
          socket.send(JSON.stringify({ action: 'session.close' }));
          let timer;
          try {
            await Promise.race([
              this.closeReceipt.promise,
              new Promise(resolve => { timer = setTimeout(resolve, 5000); }),
            ]);
          } finally {
            clearTimeout(timer);
          }
        } catch {}
      }
      this.closed = true;
      try { socket?.close(); } catch {}
      this.emit('closed');
    })();
  }
}
