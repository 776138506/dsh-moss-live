import { EventEmitter } from 'node:events';
import WebSocket from 'ws';

export class OpenAIRealtimeError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = 'OpenAIRealtimeError';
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
  try { url = new URL(options.endpoint); } catch { throw new OpenAIRealtimeError('configuration', 'Invalid realtime endpoint'); }
  if (url.protocol !== 'wss:' || !url.hostname || url.hash || !options.model?.trim()) {
    throw new OpenAIRealtimeError('configuration', 'A WSS endpoint and model are required');
  }
  url.searchParams.set('model', options.model.trim());
  return url;
}

const BUILTIN_VOICES = new Set(['alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse', 'marin', 'cedar']);

/** Converts the DSH client's PCM16/16 kHz stream to OpenAI's PCM16/24 kHz stream. */
export class Pcm16Resampler {
  previous = undefined;
  phase = 0;

  accept(bytes) {
    const input = new Int16Array(bytes.length / 2);
    for (let index = 0; index < input.length; index++) input[index] = bytes.readInt16LE(index * 2);
    const output = new Int16Array(Math.ceil(input.length * 1.5));
    let used = 0;
    for (const current of input) {
      if (this.previous === undefined) {
        output[used++] = current;
        this.phase = 2 / 3;
        this.previous = current;
        continue;
      }
      while (this.phase <= 1) {
        output[used++] = Math.max(-32768, Math.min(32767, Math.round(this.previous + (current - this.previous) * this.phase)));
        this.phase += 2 / 3;
      }
      this.phase -= 1;
      this.previous = current;
    }
    const result = Buffer.alloc(used * 2);
    for (let index = 0; index < used; index++) result.writeInt16LE(output[index], index * 2);
    return result;
  }
}

/** Host-only OpenAI GA Realtime WebSocket protocol with the common DSH provider interface. */
export class OpenAIRealtimeConnection extends EventEmitter {
  constructor(options, apiKey, connector = connectSocket) {
    super();
    this.options = options;
    this.apiKey = apiKey.trim();
    this.connector = connector;
    this.socket = undefined;
    this.runs = new Map();
    this.userText = new Map();
    this.pendingUserTurns = [];
    this.resampler = new Pcm16Resampler();
    this.outputRate = 24000;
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

  run(id) {
    let run = this.runs.get(id);
    if (!run) {
      run = {
        runId: id, turnId: this.pendingUserTurns.shift() || id, assistant: '', chunks: new Map(),
        nextChunk: 0, playedMs: 0, networkDone: false, done: false, cut: false,
      };
      this.runs.set(id, run);
    }
    return run;
  }

  async start() {
    if (this.ready) return;
    if (this.socket) throw new OpenAIRealtimeError('connection', 'Realtime session is already starting');
    if (!this.apiKey) throw new OpenAIRealtimeError('missing-key', 'API Key is not configured');
    if (/[\r\n]/.test(this.apiKey)) throw new OpenAIRealtimeError('missing-key', 'API Key is invalid');
    const url = endpointOf(this.options);
    const updated = deferred();
    this.updated = updated;
    try {
      this.socket = await this.connector(url, { Authorization: `Bearer ${this.apiKey}` });
      this.socket.on('message', packet => this.accept(packet));
      this.socket.on('close', () => this.disconnected());
      this.socket.on('error', () => {});
      const voice = this.options.voiceName?.trim();
      const session = {
        type: 'realtime', output_modalities: ['audio'], instructions: this.options.instructions || '',
        audio: {
          input: {
            format: { type: 'audio/pcm', rate: 24000 },
            transcription: { model: 'gpt-realtime-whisper' },
            turn_detection: {
              type: 'semantic_vad', eagerness: this.options.eagerness || 'auto',
              create_response: true, interrupt_response: true,
            },
          },
          output: {
            format: { type: 'audio/pcm', rate: 24000 },
            ...(voice ? { voice: BUILTIN_VOICES.has(voice) ? voice : { id: voice } } : {}),
          },
        },
      };
      let timer;
      try {
        if (!this.send({ type: 'session.update', session })) throw new OpenAIRealtimeError('connection', 'Realtime socket is not open');
        await Promise.race([
          updated.promise,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new OpenAIRealtimeError('connection', 'Timed out waiting for session.updated')), 20000);
          }),
        ]);
      } finally { clearTimeout(timer); }
      this.updated = undefined;
      this.ready = true;
      this.emit('ready', { sampleRate: this.outputRate, provider: 'openai_realtime', model: this.options.model });
      this.emit('status', { phase: 'listening' });
    } catch (error) {
      await this.end();
      if (error instanceof OpenAIRealtimeError) throw error;
      const text = String(error?.message ?? error);
      throw new OpenAIRealtimeError(/401|403|unauthorized/i.test(text) ? 'unauthorized' : 'connection', 'Could not start realtime session');
    }
  }

  accept(packet) {
    if (this.closed) return;
    try {
      const event = JSON.parse(String(packet));
      if (!event || typeof event !== 'object' || typeof event.type !== 'string') throw new Error();
      this.acceptEvent(event);
    } catch (error) {
      this.emit('failure', error instanceof OpenAIRealtimeError ? error : new OpenAIRealtimeError('protocol', 'Invalid OpenAI Realtime event'), true);
    }
  }

  acceptEvent(event) {
    if (this.ending) return;
    const type = event.type;
    if (type === 'session.updated') {
      this.updated?.resolve(event.session);
      return;
    }
    if (type === 'error') {
      const code = String(event.error?.code || event.error?.type || 'server');
      const error = new OpenAIRealtimeError(code, String(event.error?.message || code));
      if (this.updated) { this.updated.reject(error); this.updated = undefined; }
      else this.emit('failure', error, false);
      return;
    }
    if (type === 'input_audio_buffer.speech_started') {
      for (const run of this.runs.values()) {
        run.cut = true;
        this.emit('stop', { runId: run.runId, reason: 'interrupted' });
      }
      this.emit('status', { phase: 'listening' });
      return;
    }
    if (type === 'conversation.item.input_audio_transcription.delta'
      || type === 'conversation.item.input_audio_transcription.completed') {
      const item = String(event.item_id || '');
      if (!item) return;
      if (!this.userText.has(item)) {
        this.userText.set(item, '');
        this.pendingUserTurns.push(item);
      }
      const done = type.endsWith('.completed');
      const text = done ? String(event.transcript || '') : this.userText.get(item) + String(event.delta || '');
      this.userText.set(item, text);
      this.emit('transcript', { text, user: true, turn: item, done });
      return;
    }
    if (type === 'response.created') {
      const id = String(event.response?.id || '');
      if (id) this.run(id);
      this.emit('status', { phase: 'thinking' });
      return;
    }
    const responseId = String(event.response_id || event.response?.id || '');
    if (type === 'response.output_audio.delta') {
      if (!responseId || typeof event.item_id !== 'string' || !Number.isSafeInteger(event.content_index)) {
        throw new OpenAIRealtimeError('protocol', 'Invalid output audio context');
      }
      const bytes = Buffer.from(String(event.delta || ''), 'base64');
      if (!bytes.length || bytes.length > 256 * 1024 || bytes.toString('base64') !== event.delta) {
        throw new OpenAIRealtimeError('protocol', 'Invalid output audio data');
      }
      const run = this.run(responseId);
      const chunkId = `${responseId}:${run.nextChunk++}`;
      run.chunks.set(chunkId, { bytes: bytes.length });
      run.audioItem = { itemId: event.item_id, contentIndex: event.content_index };
      this.emit('audio', {
        runId: responseId, turnId: run.turnId, chunkId, bytes, sampleRate: this.outputRate,
      });
      return;
    }
    if (type === 'response.output_audio.done') {
      if (!responseId) return;
      const run = this.run(responseId);
      run.networkDone = true;
      this.emit('audioEnd', { runId: responseId, turnId: run.turnId });
      return;
    }
    if (type === 'response.output_audio_transcript.delta' || type === 'response.output_audio_transcript.done') {
      if (!responseId) return;
      const run = this.run(responseId);
      const done = type.endsWith('.done');
      run.assistant = done ? String(event.transcript || '') : run.assistant + String(event.delta || '');
      this.emit('transcript', { text: run.assistant, user: false, turn: run.turnId, reply: responseId, done });
      return;
    }
    if (type === 'response.done') {
      if (!responseId) return;
      const run = this.run(responseId);
      run.done = true;
      run.cut ||= event.response?.status !== 'completed';
      this.emit('transcript', {
        text: run.assistant, user: false, turn: run.turnId, reply: responseId, done: true, cut: run.cut,
      });
      this.emit('status', { phase: 'listening' });
      if (!run.chunks.size && run.networkDone) this.runs.delete(responseId);
    }
  }

  sendAudio(bytes) {
    if (!this.ready || this.muted || this.ending || this.closed) return false;
    if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 65536 || bytes.length % 2) return false;
    const input = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    const audio = this.resampler.accept(input).toString('base64');
    this.socket.send(JSON.stringify({ type: 'input_audio_buffer.append', audio }));
    return true;
  }

  playbackChunkCompleted(runId, _turnId, chunkId) {
    const run = this.runs.get(runId);
    const chunk = run?.chunks.get(chunkId);
    if (!chunk) return false;
    run.chunks.delete(chunkId);
    run.playedMs += chunk.bytes / 2 / this.outputRate * 1000;
    return true;
  }

  playbackCompleted(runId) {
    const run = this.runs.get(runId);
    if (!run) return false;
    if (run.networkDone) this.runs.delete(runId);
    return true;
  }

  interrupt(runId, _turnId, playedAudioMs = 0) {
    const run = this.runs.get(runId);
    if (!run) return false;
    const played = Math.max(run.playedMs, Number.isFinite(playedAudioMs) ? playedAudioMs : 0);
    let sent = false;
    if (!run.done) sent = this.send({ type: 'response.cancel' }) || sent;
    if (run.audioItem && played > 0) sent = this.send({
      type: 'conversation.item.truncate', item_id: run.audioItem.itemId,
      content_index: run.audioItem.contentIndex, audio_end_ms: Math.round(played),
    }) || sent;
    run.cut = true;
    this.emit('stop', { runId, reason: 'interrupted' });
    this.emit('status', { phase: 'listening' });
    return sent;
  }

  setMuted(muted) { this.muted = muted === true; }

  disconnected() {
    if (this.closed) return;
    this.closed = true;
    this.closeReceipt.resolve({});
    this.updated?.reject(new OpenAIRealtimeError('connection', 'Realtime connection closed'));
    if (!this.ending) this.emit('failure', new OpenAIRealtimeError('connection', 'Realtime connection closed'), true);
    this.emit('closed');
  }

  end() {
    return this.ending ??= (async () => {
      this.ready = false;
      const socket = this.socket;
      if (socket && !this.closed) {
        try {
          socket.close(1000, 'call ended');
          let timer;
          try {
            await Promise.race([this.closeReceipt.promise, new Promise(resolve => { timer = setTimeout(resolve, 5000); })]);
          } finally { clearTimeout(timer); }
        } catch {}
      }
      if (!this.closed) {
        this.closed = true;
        this.closeReceipt.resolve({});
        this.emit('closed');
      }
    })();
  }
}
