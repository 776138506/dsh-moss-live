import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { OpenAIRealtimeConnection, Pcm16Resampler } from '../lib/openai-realtime.js';

class FakeSocket extends EventEmitter {
  sent = [];
  closed = false;
  send(packet) {
    if (this.closed) throw new Error('closed');
    this.sent.push(packet);
    const message = JSON.parse(String(packet));
    if (message.type === 'session.update') {
      queueMicrotask(() => this.emit('message', JSON.stringify({ type: 'session.updated', session: message.session })));
    }
  }
  close() { this.closed = true; queueMicrotask(() => this.emit('close')); }
  json() { return this.sent.map(packet => JSON.parse(String(packet))); }
}

function options(overrides = {}) {
  return {
    endpoint: 'wss://example.test/v1/realtime', model: 'gpt-realtime-2.1', voiceName: 'marin',
    eagerness: 'high', instructions: '请使用中文回复。', ...overrides,
  };
}

test('OpenAI start uses GA session fields and keeps credentials in Host headers', async () => {
  const socket = new FakeSocket();
  let target;
  const call = new OpenAIRealtimeConnection(options(), 'test-secret', async (url, headers) => {
    target = { url, headers };
    return socket;
  });
  await call.start();
  assert.equal(target.url.searchParams.get('model'), 'gpt-realtime-2.1');
  assert.equal(target.headers.Authorization, 'Bearer test-secret');
  assert.equal(target.headers['OpenAI-Beta'], undefined);
  const update = socket.json()[0];
  assert.equal(update.type, 'session.update');
  assert.equal(update.session.type, 'realtime');
  assert.deepEqual(update.session.output_modalities, ['audio']);
  assert.deepEqual(update.session.audio.input.format, { type: 'audio/pcm', rate: 24000 });
  assert.equal(update.session.audio.input.transcription.model, 'gpt-realtime-whisper');
  assert.deepEqual(update.session.audio.input.turn_detection, {
    type: 'semantic_vad', eagerness: 'high', create_response: true, interrupt_response: true,
  });
  assert.equal(update.session.audio.output.voice, 'marin');
  assert.equal(JSON.stringify(socket.json()).includes('test-secret'), false);
  await call.end();
});

test('OpenAI custom voices use an object and invalid endpoints fail before connecting', async () => {
  const socket = new FakeSocket();
  const call = new OpenAIRealtimeConnection(options({ voiceName: 'voice_1234' }), 'key', async () => socket);
  await call.start();
  assert.deepEqual(socket.json()[0].session.audio.output.voice, { id: 'voice_1234' });
  await call.end();
  let connections = 0;
  await assert.rejects(new OpenAIRealtimeConnection(options({ endpoint: 'https://example.test' }), 'key', async () => {
    connections++;
    return new FakeSocket();
  }).start(), error => error.code === 'configuration');
  assert.equal(connections, 0);
});

test('PCM16 input is resampled from 16 kHz to 24 kHz across chunk boundaries', () => {
  const resampler = new Pcm16Resampler();
  const one = Buffer.alloc(2);
  one.writeInt16LE(1000);
  const two = Buffer.alloc(4);
  two.writeInt16LE(2000, 0);
  two.writeInt16LE(3000, 2);
  const output = Buffer.concat([resampler.accept(one), resampler.accept(two)]);
  assert.equal(output.length, 8);
  assert.deepEqual([0, 2, 4, 6].map(offset => output.readInt16LE(offset)), [1000, 1667, 2333, 3000]);
});

test('audio, transcripts, playback accounting and manual truncation retain response identity', async () => {
  const socket = new FakeSocket();
  const call = new OpenAIRealtimeConnection(options(), 'key', async () => socket);
  const audio = [];
  const transcripts = [];
  call.on('audio', event => audio.push(event));
  call.on('transcript', event => transcripts.push(event));
  await call.start();
  assert.equal(call.sendAudio(Buffer.from([0, 0, 1, 0, 2, 0, 3, 0])), true);
  assert.equal(Buffer.from(socket.json().at(-1).audio, 'base64').length, 10);
  call.acceptEvent({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item-user', transcript: '你好' });
  call.acceptEvent({ type: 'response.created', response: { id: 'resp-1' } });
  call.acceptEvent({ type: 'response.output_audio_transcript.delta', response_id: 'resp-1', delta: '你' });
  call.acceptEvent({ type: 'response.output_audio_transcript.done', response_id: 'resp-1', transcript: '你好' });
  const delta = Buffer.from([1, 2, 3, 4]).toString('base64');
  call.acceptEvent({ type: 'response.output_audio.delta', response_id: 'resp-1', item_id: 'item-assistant', content_index: 0, delta });
  call.acceptEvent({ type: 'response.output_audio.done', response_id: 'resp-1' });
  assert.equal(audio[0].turnId, 'item-user');
  assert.equal(audio[0].sampleRate, 24000);
  assert.equal(call.playbackChunkCompleted('resp-1', 'item-user', audio[0].chunkId), true);
  assert.equal(call.interrupt('resp-1', 'item-user', 12.4), true);
  assert.deepEqual(socket.json().at(-2), { type: 'response.cancel' });
  assert.deepEqual(socket.json().at(-1), {
    type: 'conversation.item.truncate', item_id: 'item-assistant', content_index: 0, audio_end_ms: 12,
  });
  call.acceptEvent({ type: 'response.done', response: { id: 'resp-1', status: 'cancelled' } });
  assert.equal(transcripts.at(-1).turn, 'item-user');
  assert.equal(transcripts.at(-1).cut, true);
  await call.end();
});

test('server VAD stops local playback without requiring a manual response.cancel', async () => {
  const socket = new FakeSocket();
  const call = new OpenAIRealtimeConnection(options(), 'key', async () => socket);
  const stopped = [];
  call.on('stop', event => stopped.push(event));
  await call.start();
  call.acceptEvent({ type: 'response.created', response: { id: 'resp-1' } });
  call.acceptEvent({ type: 'response.output_audio.delta', response_id: 'resp-1', item_id: 'item-a', content_index: 0,
    delta: Buffer.from([1, 2]).toString('base64') });
  call.acceptEvent({ type: 'response.output_audio.done', response_id: 'resp-1' });
  call.acceptEvent({ type: 'response.done', response: { id: 'resp-1', status: 'completed' } });
  call.acceptEvent({ type: 'input_audio_buffer.speech_started', item_id: 'item-u' });
  assert.equal(stopped[0].runId, 'resp-1');
  assert.equal(socket.json().some(message => message.type === 'response.cancel'), false);
  await call.end();
});
