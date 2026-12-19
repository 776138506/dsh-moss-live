import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { credentialRef } from '@deepseek-ai/dsh-credentials';
import { mossOptions, runtimeConfig } from './config.js';
import { MossLiveConnection, MossLiveError } from './moss-live.js';
import { createDelegationBridge, runDshDelegation } from './delegation.js';
import { resolveTerminalUserId } from './identity.js';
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
    this.delegation = undefined;
    this.ending = undefined;
    this.recordChain = Promise.resolve();
  }

  async start(clientCapabilities = {}) {
    if (this.connection) throw new RealtimeCallError('already-started', 'Call has already started');
    if (!this.config.enabled) throw new RealtimeCallError('disabled', 'Enable the realtime speech plugin first');
    if (typeof this.sessionId !== 'string' || !this.sessionId) {
      throw new RealtimeCallError('session-required', 'Choose a DSH conversation before calling');
    }
    const resolved = await this.ctx.credentials.resolve(credentialRef(this.config.credentialRef));
    const key = resolved?.value?.trim();
    if (!key) throw new RealtimeCallError('missing-key', `Configure credential ${this.config.credentialRef}`);
    const options = mossOptions(this.config);
    if (options.memoryScope === 'user') {
      try {
        options.userId = await resolveTerminalUserId(this.ctx, options.userId);
      } catch {
        throw new RealtimeCallError('configuration', 'Could not prepare terminal user memory');
      }
    }
    const connection = this.connection = new MossLiveConnection(options, key, this.connector);
    connection.setVideoCapabilities(clientCapabilities.video);
    this.provider = 'moss_live';
    this.model = options.model;
    if (options.delegation === 'client') {
      this.delegation = createDelegationBridge({
        run: (task, context) => runDshDelegation(this.ctx, this.sessionId, task, context),
        send: frame => {
          if (!connection.send(frame)) throw new RealtimeCallError('delegation', '实时连接已关闭，无法回传本地任务');
        },
        onError: () => this.emit('failure', new RealtimeCallError('delegation', '本地后台委派失败'), false),
      });
      connection.setDelegationBridge(this.delegation);
    }
    connection.on('ready', event => this.emit('ready', { ...event, callId: this.callId }));
    connection.on('status', event => this.emit('status', event));
    connection.on('transcript', event => {
      this.log.accept(event);
      this.emit('transcript', event);
      if (event.final) this.publishRecord(this.record());
    });
    connection.on('audio', event => this.emit('audio', event));
    connection.on('audioEnd', event => this.emit('audioEnd', event));
    connection.on('stop', event => this.emit('stop', event));
    connection.on('delegation', event => this.emit('delegation', event));
    connection.on('failure', (error, fatal) => this.emit('failure', publicError(error), fatal));
    connection.once('closed', () => {
      this.detachDelegation();
      this.record().then(
        status => this.emit('recorded', status),
        error => this.recordFailed(error),
      ).finally(() => this.emit('closed'));
    });
    try {
      await connection.start();
    } catch (error) {
      throw publicError(error);
    }
  }

  detachDelegation() {
    this.delegation?.detach();
  }

  publishRecord(promise) {
    promise.then(status => this.emit('recorded', status), error => this.recordFailed(error));
  }

  recordFailed(error) {
    this.emit('recordFailure', publicError(error));
  }

  sendAudio(bytes) { return this.connection?.sendAudio(bytes) ?? false; }
  setVideoEnabled(source, enabled) { return this.connection?.setVideoEnabled(source, enabled) ?? false; }
  sendVideo(frame) { return this.connection?.sendVideo(frame) ?? false; }
  setMuted(muted) { this.connection?.setMuted(muted); }
  playbackChunkCompleted(runId, turnId, chunkId) {
    return this.connection?.playbackChunkCompleted(runId, turnId, chunkId) ?? false;
  }
  playbackCompleted(runId, turnId) { return this.connection?.playbackCompleted(runId, turnId) ?? false; }
  interrupt(runId, turnId, playedAudioMs) {
    return this.connection?.interrupt(runId, turnId, playedAudioMs) ?? false;
  }

  record() {
    const turns = this.log.snapshot();
    if (!turns.length) return Promise.resolve({ ok: true, status: 'empty' });
    const request = () => appendRealtimeTranscript(this.ctx, {
      sessionId: this.sessionId,
      callId: this.callId,
      turns,
      source: { provider: this.provider || 'moss_live', model: this.model || this.config.developer.model },
    });
    const writing = this.recordChain.catch(() => {}).then(request);
    this.recordChain = writing;
    return writing;
  }

  end() {
    return this.ending ??= (async () => {
      this.detachDelegation();
      await this.connection?.end();
    })();
  }
}

export function publicError(error) {
  if (error instanceof MossLiveError || error instanceof RealtimeCallError) {
    return new RealtimeCallError(error.code, error.message);
  }
  if (error?.name === 'TranscriptError') return new RealtimeCallError(error.code, error.message);
  return new RealtimeCallError('call-failed', 'Realtime call failed');
}
