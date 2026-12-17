import { WebSocketServer } from 'ws';
import { HostRealtimeCall, publicError } from './call.js';
import { registerVoiceRoutes } from './voice-http.js';

export const DESKTOP_STREAM_PATH = '/dsh-realtime-assistant/v1/stream';
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);

export function attachDesktopSocket(ws, callFactory) {
  let call;
  let ended = false;
  let ending = false;
  let audioSeq = 0;
  let inputSeq = 0;
  let hangupTimer;
  const send = message => {
    if (ws.readyState !== 1 || ws.bufferedAmount > 1024 * 1024) {
      if (ws.bufferedAmount > 1024 * 1024) ws.close(1013, 'backlog');
      return false;
    }
    ws.send(JSON.stringify(message));
    return true;
  };
  const failure = (error, fatal = true) => {
    const safe = publicError(error);
    send({ t: 'failure', code: safe.code, message: safe.message, fatal });
    if (fatal) ws.close(1011, 'call failed');
  };
  const end = () => {
    if (ended) return;
    ended = true;
    clearTimeout(hangupTimer);
    const active = call;
    call = undefined;
    if (active) Promise.resolve(active.end()).catch(() => {});
  };
  const hangup = () => {
    if (ending || ended) return;
    ending = true;
    if (!call) { ws.close(1000, 'hang up'); return; }
    hangupTimer = setTimeout(() => { end(); ws.close(1000, 'record timeout'); }, 5000);
    Promise.resolve(call.end()).catch(error => { failure(error); end(); });
  };
  const bind = active => {
    active.on('ready', event => send({ t: 'ready', ...event }));
    active.on('status', event => send({ t: 'status', ...event }));
    active.on('transcript', event => send({ t: 'transcript', ...event }));
    active.on('audio', event => {
      for (let offset = 0; offset < event.bytes.length; offset += 1024) {
        const part = event.bytes.subarray(offset, Math.min(offset + 1024, event.bytes.length));
        send({ t: 'audio', runId: event.runId, turnId: event.turnId, chunkId: event.chunkId,
          sampleRate: event.sampleRate, seq: ++audioSeq, data: part.toString('base64'),
          last: offset + 1024 >= event.bytes.length });
      }
    });
    active.on('audioEnd', event => send({ t: 'audioEnd', ...event }));
    active.on('stop', event => send({ t: 'stop', ...event }));
    active.on('delegation', event => send({ t: 'delegation', ...event }));
    active.on('failure', failure);
    active.on('recorded', status => send({ t: 'recorded', status: status.status }));
    active.on('recordFailure', error => send({ t: 'recordFailure', code: error.code, message: error.message }));
    active.on('closed', () => {
      if (ended) return;
      ended = true;
      call = undefined;
      clearTimeout(hangupTimer);
      send({ t: 'closed' });
      ws.close(1000, 'call ended');
    });
  };
  ws.on('message', async (packet, binary) => {
    if (ended) return;
    if (binary) {
      if (packet.length > 65536 || packet.length % 2 || !call?.sendAudio(packet)) {
        send({ t: 'dropped', reason: 'audio-not-ready' });
      }
      return;
    }
    let message;
    try { message = JSON.parse(String(packet)); } catch { ws.close(1008, 'not JSON'); return; }
    if (!message || typeof message.t !== 'string' || (ending && message.t !== 'end')) return;
    try {
      if (message.t === 'start') {
        if (call || ending || !id(message.sessionId)) throw publicError(null);
        call = callFactory(message.sessionId);
        bind(call);
        await call.start();
      } else if (message.t === 'end') {
        hangup();
      } else if (!call) {
        send({ t: 'dropped', reason: 'call-not-ready' });
      } else if (message.t === 'audio') {
        if (!Number.isSafeInteger(message.seq) || message.seq !== inputSeq + 1
          || typeof message.data !== 'string' || message.data.length < 4
          || message.data.length > 1400 || message.data.length % 4) {
          send({ t: 'dropped', reason: 'invalid-audio' });
          return;
        }
        const bytes = Buffer.from(message.data, 'base64');
        if (!bytes.length || bytes.length > 1024 || bytes.length % 2 || bytes.toString('base64') !== message.data) {
          send({ t: 'dropped', reason: 'invalid-audio' });
          return;
        }
        inputSeq = message.seq;
        if (!call?.sendAudio(bytes)) send({ t: 'dropped', reason: 'audio-not-ready' });
      } else if (message.t === 'mute') {
        call.setMuted(message.muted === true);
      } else if (message.t === 'interrupt' && id(message.runId) && id(message.turnId)) {
        call.interrupt(message.runId, message.turnId,
          typeof message.playedAudioMs === 'number' && Number.isFinite(message.playedAudioMs) ? message.playedAudioMs : 0);
      } else if (message.t === 'played' && id(message.runId) && id(message.turnId) && id(message.chunkId)) {
        call.playbackChunkCompleted(message.runId, message.turnId, message.chunkId);
      } else if (message.t === 'playedRun' && id(message.runId) && id(message.turnId)) {
        call.playbackCompleted(message.runId, message.turnId);
      }
    } catch (error) {
      failure(error);
      end();
    }
  });
  ws.on('close', end);
  ws.on('error', end);
}

export function registerDesktopRoute(ctx, config, voices) {
  const server = new WebSocketServer({ noServer: true, maxPayload: 65536 });
  const sockets = new Set();
  const removeVoices = voices ? registerVoiceRoutes(ctx, voices) : () => {};
  const removeUpgrade = ctx.webServer.registerUpgrade({
    path: DESKTOP_STREAM_PATH,
    handler(req, socket, head, peer) {
      if (peer?.principal?.kind !== 'owner') {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      server.handleUpgrade(req, socket, head, ws => {
        sockets.add(ws);
        ws.once('close', () => sockets.delete(ws));
        const abort = () => ws.close(1001, 'peer disposed');
        peer.signal.addEventListener('abort', abort, { once: true });
        ws.once('close', () => peer.signal.removeEventListener('abort', abort));
        attachDesktopSocket(ws, sessionId => new HostRealtimeCall(ctx, config, sessionId));
      });
    },
  });
  ctx.on('dispose', async () => {
    removeUpgrade();
    removeVoices();
    for (const ws of sockets) ws.close(1001, 'plugin unloaded');
    await new Promise(resolve => server.close(resolve));
  });
}
