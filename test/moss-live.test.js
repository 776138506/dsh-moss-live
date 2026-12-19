import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { MossLiveConnection, MossLiveError } from '../lib/moss-live.js';
import { buildSessionUpdate, mossOptions } from '../lib/config.js';

class FakeSocket extends EventEmitter {
  sent = [];
  closed = false;
  send(packet, options) {
    if (this.closed) throw new Error('closed');
    this.sent.push({ packet, options });
    if (typeof packet !== 'string') return;
    const message = JSON.parse(packet);
    const replies = {
      attach_session: ['session_attached', { session_id: 'moss-session' }],
      change_voice: ['voice_changed', { error: '' }],
      'session.update': ['session.updated', { error: '' }],
      'media.configure': ['media.configured', { error: '', output_audio: { sample_rate: 24000 },
        ...(this.videoCodec ? { video: { stream: { codec: this.videoCodec } } } : {}) }],
      'media.output.configure': ['media.output.configured', { error: '' }],
      'session.close': ['session.closed', { usage: {} }],
    };
    const reply = replies[message.action];
    if (reply) queueMicrotask(() => this.emit('message', JSON.stringify({ action: reply[0], data: reply[1] }), false));
  }
  close() { this.closed = true; queueMicrotask(() => this.emit('close')); }
  json() { return this.sent.filter(item => typeof item.packet === 'string').map(item => JSON.parse(item.packet)); }
}

function options(overrides = {}) {
  return {
    endpoint: 'wss://example.test/v1/realtime', model: 'moss-live-1.1', outputRate: 48000,
    memoryScope: 'session', delegation: 'none', voiceName: '', output: {}, session: { reply_language: 'auto' },
    ...overrides,
  };
}

test('start keeps the key in Host headers and follows official configuration order', async () => {
  const socket = new FakeSocket();
  let target;
  const call = new MossLiveConnection(options({
    memoryScope: 'user', userId: 'person 1', delegation: 'server', voiceName: 'voice-id',
    output: { speed: 0.9, volumeDb: -2, deliveryLeadMs: 600 },
  }), 'test-secret', async (url, headers) => {
    target = { url, headers };
    return socket;
  });
  await call.start();
  assert.equal(target.url.searchParams.get('model'), 'moss-live-1.1');
  assert.equal(target.url.searchParams.get('user'), 'person 1');
  assert.equal(target.headers.Authorization, 'Bearer test-secret');
  assert.equal(JSON.stringify(socket.json()).includes('test-secret'), false);
  assert.deepEqual(socket.json().map(item => item.action), [
    'attach_session', 'change_voice', 'session.update', 'media.configure', 'media.output.configure', 'mic_state',
  ]);
  assert.deepEqual(socket.json()[0].delegation, { type: 'server' });
  assert.deepEqual(socket.json()[4], { action: 'media.output.configure', volume_db: -2, speed: 0.9, delivery_lead_ms: 600 });
  assert.equal(call.outputRate, 24000);
  assert.equal(call.sendAudio(new Uint8Array([1, 2])), true);
  call.setMuted(true);
  assert.equal(call.sendAudio(new Uint8Array([1, 2])), false);
  await call.end();
});

test('video negotiation gates source state and writes tagged audio and MOSS video packets', async () => {
  const socket = new FakeSocket();
  socket.videoCodec = 'h264';
  const call = new MossLiveConnection(options(), 'test-secret', async () => socket);
  call.setVideoCapabilities({ codecs: ['h264', 'vp8'], sources: ['camera', 'screen'] });
  let ready;
  call.on('ready', event => { ready = event; });
  await call.start();
  assert.deepEqual(ready.video, { codec: 'h264', sources: ['camera', 'screen'] });
  assert.deepEqual(socket.json().map(item => item.action), [
    'attach_session', 'media.mode', 'session.update', 'media.configure', 'mic_state',
  ]);
  assert.deepEqual(socket.json()[1], { action: 'media.mode', binary_protocol: 'tagged-v1' });
  assert.deepEqual(socket.json()[3].video, { stream: { codecs: ['h264', 'vp8'] } });
  assert.equal(call.sendVideo({ source: 'camera', codec: 'h264', timestamp: 0, bytes: Uint8Array.of(1) }), false);
  assert.equal(call.setVideoEnabled('camera', true), true);
  assert.equal(call.sendAudio(Uint8Array.of(1, 0)), true);
  const audio = socket.sent.at(-1).packet;
  assert.deepEqual([...audio], [0, 1, 0]);
  assert.equal(call.sendVideo({ source: 'camera', codec: 'h264', timestamp: 16000, keyframe: true,
    first: true, last: true, bytes: Uint8Array.of(1, 2, 3) }), true);
  const video = socket.sent.at(-1).packet;
  assert.equal(video[0], 0x05);
  assert.equal(video.readBigUInt64LE(1), 16000n);
  assert.equal(video[9], 1);
  assert.deepEqual([...video.subarray(10)], [1, 2, 3]);
  assert.equal(call.sendVideo({ source: 'camera', codec: 'h264', timestamp: 16001,
    first: false, last: false, bytes: Uint8Array.of(4) }), true);
  assert.equal(socket.sent.at(-1).packet[9], 6);
  assert.equal(call.setVideoEnabled('camera', false), true);
  assert.equal(call.sendVideo({ source: 'camera', codec: 'h264', timestamp: 16002, bytes: Uint8Array.of(5) }), false);
  await call.end();
});

test('unexpected close retains the public code and reason without exposing the key', async () => {
  const socket = new FakeSocket();
  const call = new MossLiveConnection(options(), 'test-secret', async () => socket);
  let failure;
  call.on('failure', error => { failure = error; });
  await call.start();
  socket.emit('close', 1008, Buffer.from('invalid video: test-secret'));
  assert.equal(failure.code, 'connection');
  assert.equal(failure.message, 'Realtime connection closed (1008: invalid video: [redacted])');
  await call.end();
});

test('audio contexts, final transcripts and playback receipts retain run identity', async () => {
  const socket = new FakeSocket();
  const call = new MossLiveConnection(options(), 'test-secret', async () => socket);
  const audio = [];
  const transcripts = [];
  call.on('audio', event => audio.push(event));
  call.on('transcript', event => transcripts.push(event));
  await call.start();
  const event = (action, data) => call.acceptEvent(action, data);
  event('response.created', { run_id: 'run-1', turn_id: 'turn-1' });
  event('output.transcript.updated', { run_id: 'run-1', turn_id: 'turn-1', text: '你' });
  event('output.transcript.done', { run_id: 'run-1', turn_id: 'turn-1', text: '你好' });
  event('response.audio.context', { run_id: 'run-1', turn_id: 'turn-1', chunk_id: 'chunk-1' });
  call.accept(Buffer.from([1, 2, 3, 4]), true);
  event('response.audio.done', { run_id: 'run-1', turn_id: 'turn-1' });
  event('response.ended', { run_id: 'run-1', turn_id: 'turn-1', status: 'completed' });
  assert.deepEqual(audio, [{ runId: 'run-1', turnId: 'turn-1', chunkId: 'chunk-1', bytes: Buffer.from([1, 2, 3, 4]), sampleRate: 24000 }]);
  assert.equal(transcripts.at(-1).text, '你好');
  assert.equal(transcripts.at(-1).done, true);
  assert.equal(transcripts.at(-1).cut, false);
  call.playbackChunkCompleted('run-1', 'turn-1', 'chunk-1');
  call.playbackCompleted('run-1', 'turn-1');
  assert.deepEqual(socket.json().at(-2), { action: 'playback.chunk.completed', run_id: 'run-1', turn_id: 'turn-1', chunk_id: 'chunk-1' });
  assert.deepEqual(socket.json().at(-1), { action: 'playback.completed', run_id: 'run-1', turn_id: 'turn-1' });
  call.interrupt('run-1', 'turn-1', 12.4);
  assert.deepEqual(socket.json().at(-1), {
    action: 'playback.stopped', run_id: 'run-1', turn_id: 'turn-1', played_audio_ms: 12, reason: 'skipped',
  });
  await call.end();
});

test('nested service errors retain their reason and reject unsupported voices as configuration', async () => {
  const socket = new FakeSocket();
  const call = new MossLiveConnection(options({ voiceName: 'unsupported-voice' }), 'test-secret', async () => socket);
  call.socket = socket;
  const pending = call.request('change_voice', { voice_name: 'unsupported-voice' }, 'voice_changed');
  call.acceptEvent('error', { error: {
    code: 'tts_voice_reference_format_unsupported',
    message: 'Choose another voice or upload a supported recording.',
  } });
  await assert.rejects(pending, error => {
    assert.equal(error.code, 'configuration');
    assert.equal(error.message, 'Choose another voice or upload a supported recording.');
    return true;
  });
});

test('configuration and credential validation fail before connecting', async () => {
  let connections = 0;
  const connector = async () => { connections++; return new FakeSocket(); };
  await assert.rejects(new MossLiveConnection(options(), '', connector).start(), error => error.code === 'missing-key');
  await assert.rejects(new MossLiveConnection(options({ memoryScope: 'user' }), 'key', connector).start(), error => error.code === 'configuration');
  await assert.rejects(new MossLiveConnection(options({ endpoint: 'https://example.test' }), 'key', connector).start(), error => error.code === 'configuration');
  assert.equal(connections, 0);
});

test('configuration uses only official fields and no fabricated emotion option', () => {
  const config = {
    persona: { name: '小莫', aliases: '莫莫, 助手', prompt: '温和、冷静' },
    conversation: {
      instructions: '会议中简洁回答', scenarioPreset: 'cautious', scenarioDescription: '多人会议', replyLanguage: 'zh',
      memoryScope: 'session', userId: '', voiceName: '',
    },
    developer: {
      endpoint: 'wss://example.test', model: 'moss-live-1.1', outputRate: 48000, deliveryLeadMs: 0,
      idleTimeoutS: 15, wakePolicy: 'speech', delegation: 'none', speed: 1, volumeDb: 0,
    },
  };
  const session = buildSessionUpdate(config);
  assert.deepEqual(session.persona.aliases, ['莫莫', '助手']);
  assert.equal(session.scenario.preset, 'cautious');
  assert.equal(Object.hasOwn(session, 'emotion'), false);
  const wire = mossOptions(config);
  assert.equal(wire.output.speed, 1);
  assert.equal(Object.hasOwn(wire.output, 'deliveryLeadMs'), false);
});
