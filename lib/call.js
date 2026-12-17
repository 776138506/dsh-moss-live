import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { credentialRef } from '@deepseek-ai/dsh-credentials';
import { mossOptions, openAIOptions, runtimeConfig } from './config.js';
import { MossLiveConnection, MossLiveError } from './moss-live.js';
import { OpenAIRealtimeConnection, OpenAIRealtimeError } from './openai-realtime.js';
import { appendRealtimeTranscript, TranscriptLog } from './transcripts.js';

export class RealtimeCallError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** One Host-owned call. App/browser clients receive media and events, never credentials. */
export class HostRealtimeCall extends EventEmitter {
  constructor(ctx, config, sessionId, connector) {
    super();
    this.ctx = ctx;
    this.config = runtimeConfig(config);
    this.sessionId = sessionId;
    this.connector = connector;
    this.callId = `call-${randomBytes(12).toString('base64url')}`;
    this.log = new TranscriptLog();
    this.connection = undefined;
    this.ending = undefined;
    this.recorded = false;
  }

  async start() {
    if (this.connection) throw new RealtimeCallError('already-started', 'Call has already started');
    if (!this.config.enabled) throw new RealtimeCallError('disabled', 'Enable the realtime speech plugin first');
    if (!['moss_live', 'openai_realtime'].includes(this.config.developer.protocol)) {
      throw new RealtimeCallError('unsupported-protocol', 'Choose MOSS Live or OpenAI Realtime');
    }
    if (typeof this.sessionId !== 'string' || !this.sessionId) {
      throw new RealtimeCallError('session-required', 'Choose a DSH conversation before calling');
    }
    const resolved = await this.ctx.credentials.resolve(credentialRef(this.config.credentialRef));
    const key = resolved?.value?.trim();
    if (!key) throw new RealtimeCallError('missing-key', `Configure credential ${this.config.credentialRef}`);
    const openai = this.config.developer.protocol === 'openai_realtime';
    const options = openai ? openAIOptions(this.config) : mossOptions(this.config);
    const Connection = openai ? OpenAIRealtimeConnection : MossLiveConnection;
    const connection = this.connection = new Connection(options, key, this.connector);
    this.provider = this.config.developer.protocol;
    this.model = options.model;
    connection.on('ready', event => this.emit('ready', { ...event, callId: this.callId }));
    connection.on('status', event => this.emit('status', event));
    connection.on('transcript', event => {
      this.log.accept(event);
      this.emit('transcript', event);
    });
    connection.on('audio', event => this.emit('audio', event));
    connection.on('audioEnd', event => this.emit('audioEnd', event));
    connection.on('stop', event => this.emit('stop', event));
    connection.on('delegation', event => this.emit('delegation', event));
    connection.on('failure', (error, fatal) => this.emit('failure', publicError(error), fatal));
    connection.once('closed', () => {
      this.record().then(
        status => this.emit('recorded', status),
        error => this.emit('recordFailure', publicError(error)),
      ).finally(() => this.emit('closed'));
    });
    try {
      await connection.start();
    } catch (error) {
      throw publicError(error);
    }
  }

  sendAudio(bytes) { return this.connection?.sendAudio(bytes) ?? false; }
  setMuted(muted) { this.connection?.setMuted(muted); }
  playbackChunkCompleted(runId, turnId, chunkId) {
    return this.connection?.playbackChunkCompleted(runId, turnId, chunkId) ?? false;
  }
  playbackCompleted(runId, turnId) { return this.connection?.playbackCompleted(runId, turnId) ?? false; }
  interrupt(runId, turnId, playedAudioMs) {
    return this.connection?.interrupt(runId, turnId, playedAudioMs) ?? false;
  }

  async record() {
    if (this.recorded) return { ok: true, status: 'duplicate' };
    this.recorded = true;
    const turns = this.log.snapshot();
    if (!turns.length) return { ok: true, status: 'empty' };
    return appendRealtimeTranscript(this.ctx, {
      sessionId: this.sessionId,
      callId: this.callId,
      turns,
      source: { provider: this.provider || 'moss_live', model: this.model || this.config.developer.model },
    });
  }

  end() {
    return this.ending ??= this.connection?.end() ?? Promise.resolve();
  }
}

export function publicError(error) {
  if (error instanceof MossLiveError || error instanceof OpenAIRealtimeError || error instanceof RealtimeCallError) {
    return new RealtimeCallError(error.code, error.message);
  }
  if (error?.name === 'TranscriptError') return new RealtimeCallError(error.code, error.message);
  return new RealtimeCallError('call-failed', 'Realtime call failed');
}
