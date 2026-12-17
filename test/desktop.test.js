import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { HostRealtimeCall, RealtimeCallError } from '../lib/call.js';
import { attachDesktopSocket } from '../lib/desktop.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
async function waitFor(predicate) {
  for (let i = 0; i < 50; i++) {
    if (predicate()) return;
    await tick();
  }
  assert.fail('timed out waiting for socket event');
}

class FakeWebSocket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sent = [];
  closes = [];
  send(packet) { this.sent.push(JSON.parse(packet)); }
  close(code, reason) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closes.push([code, reason]);
    queueMicrotask(() => this.emit('close'));
  }
  receive(message) { this.emit('message', Buffer.from(JSON.stringify(message)), false); }
}

class FakeCall extends EventEmitter {
  audio = [];
  starts = 0;
  ends = 0;
  async start() { this.starts++; }
  sendAudio(bytes) { this.audio.push(Buffer.from(bytes)); return true; }
  setMuted() {}
  interrupt() {}
  playbackChunkCompleted() {}
  playbackCompleted() {}
  async end() { this.ends++; }
}

test('desktop transport uses bounded text PCM and rejects noncanonical or reordered audio', async () => {
  const ws = new FakeWebSocket();
  const call = new FakeCall();
  attachDesktopSocket(ws, () => call);
  ws.receive({ t: 'start', sessionId: 'session-1' });
  await tick();
  assert.equal(call.starts, 1);
  call.emit('audio', {
    runId: 'run-1', turnId: 'turn-1', chunkId: 'chunk-1', sampleRate: 24000, bytes: Buffer.alloc(2500),
  });
  const audio = ws.sent.filter(message => message.t === 'audio');
  assert.deepEqual(audio.map(message => [Buffer.from(message.data, 'base64').length, message.last]), [
    [1024, false], [1024, false], [452, true],
  ]);
  assert.deepEqual(audio.map(message => message.seq), [1, 2, 3]);
  ws.receive({ t: 'audio', seq: 2, data: Buffer.from([1, 0]).toString('base64') });
  assert.equal(ws.sent.at(-1).reason, 'invalid-audio');
  ws.receive({ t: 'audio', seq: 1, data: 'not base64' });
  assert.equal(ws.sent.at(-1).reason, 'invalid-audio');
  ws.receive({ t: 'audio', seq: 1, data: Buffer.from([1, 0]).toString('base64') });
  assert.deepEqual([...call.audio[0]], [1, 0]);
  call.emit('failure', new RealtimeCallError('disabled', 'disabled'), true);
  await tick();
  assert.equal(ws.sent.at(-1).code, 'disabled');
  assert.equal(call.ends, 1);
});

class FakeProviderSocket extends EventEmitter {
  sent = [];
  closed = false;
  send(packet, options) {
    if (this.closed) throw new Error('closed');
    this.sent.push({ packet, options });
    if (typeof packet !== 'string') return;
    const message = JSON.parse(packet);
    if (message.type === 'session.update') {
      queueMicrotask(() => this.emit('message', JSON.stringify({ type: 'session.updated', session: message.session }), false));
      return;
    }
    const replies = {
      attach_session: ['session_attached', { session_id: 'moss-session' }],
      'session.update': ['session.updated', { error: '' }],
      'media.configure': ['media.configured', { error: '', output_audio: { sample_rate: 24000 } }],
      'media.output.configure': ['media.output.configured', { error: '' }],
      'session.close': ['session.closed', { usage: {} }],
    };
    const reply = replies[message.action];
    if (reply) queueMicrotask(() => this.emit('message', JSON.stringify({ action: reply[0], data: reply[1] }), false));
  }
  close() { this.closed = true; queueMicrotask(() => this.emit('close')); }
}

function hostFixture(flush = true) {
  const events = [];
  const session = {
    snapshotEvents: () => events.map((data, index) => ({ ...data, seq: index })),
    append: (type, data, options) => events.push({ type, data, options }),
  };
  const agent = {
    session, status: 'idle',
    async runMaintenance(task) { return task(new AbortController().signal); },
  };
  const ctx = {
    credentials: { resolve: async () => ({ value: 'test-only-secret' }) },
    get(name) {
      return {
        sessionController: { resolveAgent: async () => ({ agent }) },
        agents: { get: () => agent, turnBoundaryOf: () => ({ lastTurn: 0 }) },
        sessions: { flush: async () => flush },
      }[name];
    },
  };
  const config = {
    enabled: true,
    credentials: { credentialRef: 'TEST_ONLY_CREDENTIAL' },
    persona: { name: '', aliases: '', prompt: '' },
    conversation: {
      instructions: '', scenarioPreset: 'normal', scenarioDescription: '', replyLanguage: 'auto', voiceName: '',
      memoryScope: 'session', userId: '',
    },
    developer: {
      protocol: 'moss_live', endpoint: 'wss://example.test/v1/realtime', model: 'moss-live-1.1', outputRate: 48000,
      deliveryLeadMs: 0, speed: 1, volumeDb: 0, idleTimeoutS: 0, wakePolicy: 'speech', delegation: 'none',
    },
  };
  return { ctx, config, events };
}

async function startHostCall(flush = true, protocol = 'moss_live') {
  const fixture = hostFixture(flush);
  fixture.config.developer.protocol = protocol;
  if (protocol === 'openai_realtime') fixture.config.developer.model = 'gpt-realtime-2.1';
  const provider = new FakeProviderSocket();
  const ws = new FakeWebSocket();
  let call;
  attachDesktopSocket(ws, sessionId => {
    call = new HostRealtimeCall(fixture.ctx, fixture.config, sessionId, async () => provider);
    return call;
  });
  ws.receive({ t: 'start', sessionId: 'session-1' });
  await waitFor(() => ws.sent.some(message => message.t === 'ready'))
    .catch(() => assert.fail(`Host did not become ready: ${JSON.stringify({ received: ws.sent, provider: provider.sent, config: call?.config })}`));
  call.connection.emit('transcript', { user: true, turn: 'turn-1', text: '你好', done: true });
  call.connection.emit('transcript', { user: false, turn: 'turn-1', reply: 'run-1', text: '你好，请讲。', done: true });
  return { ...fixture, ws, call };
}

test('hangup writes original chat and Trajectory events before recorded and closed receipts', async () => {
  const { ws, events } = await startHostCall();
  ws.receive({ t: 'end' });
  await waitFor(() => ws.sent.some(message => message.t === 'closed'));
  const kinds = ws.sent.map(message => message.t);
  assert.ok(kinds.indexOf('recorded') < kinds.indexOf('closed'));
  assert.equal(ws.sent.find(message => message.t === 'recorded').status, 'appended');
  assert.deepEqual(events.map(event => event.type), [
    'turn/start', 'step/start', 'user/message', 'assistant/message', 'step/end', 'turn/end',
  ]);
  assert.equal(events[2].data.id.includes('realtime:'), true);
});

test('OpenAI calls record into the same Session and Trajectory with the selected provider', async () => {
  const { ws, events } = await startHostCall(true, 'openai_realtime');
  ws.receive({ t: 'end' });
  await waitFor(() => ws.sent.some(message => message.t === 'closed'));
  assert.equal(ws.sent.find(message => message.t === 'recorded').status, 'appended');
  assert.equal(events[3].data.message.source.provider, 'openai_realtime');
  assert.equal(events[3].data.message.source.model, 'gpt-realtime-2.1');
  assert.deepEqual(events.map(event => event.type), [
    'turn/start', 'step/start', 'user/message', 'assistant/message', 'step/end', 'turn/end',
  ]);
});

test('a failed durable flush reaches the browser before the call closes', async () => {
  const { ws, events } = await startHostCall(false);
  ws.receive({ t: 'end' });
  await waitFor(() => ws.sent.some(message => message.t === 'closed'));
  const failure = ws.sent.find(message => message.t === 'recordFailure');
  assert.equal(failure.code, 'transcript-flush-failed');
  assert.ok(ws.sent.findIndex(message => message.t === 'recordFailure') < ws.sent.findIndex(message => message.t === 'closed'));
  assert.equal(events.at(-1).type, 'turn/end');
});
