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
    if (message.action === 'attach_session') {
      queueMicrotask(() => this.emit('message', JSON.stringify({
        action: 'session_attached',
        data: { session_id: 'moss-session', ...(message.delegation?.type ? { delegation: message.delegation.type } : {}) },
      }), false));
      return;
    }
    const replies = {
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
  const agent = { session, status: 'idle' };
  const identity = { value: '', writes: 0 };
  const ctx = {
    credentials: {
      resolve: async ref => String(ref) === 'TEST_ONLY_CREDENTIAL'
        ? { value: 'test-only-secret' }
        : identity.value ? { value: identity.value } : undefined,
      set: async (ref, value) => { identity.value = value; identity.writes++; },
    },
    get(name) {
      return {
        sessionController: { resolveAgent: async () => ({ agent }) },
        agents: { get: () => agent },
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
  return { ctx, config, events, identity };
}

async function startHostCall(flush = true, delegation = 'none', configure = () => {}) {
  const fixture = hostFixture(flush);
  fixture.config.developer.delegation = delegation;
  configure(fixture);
  const provider = new FakeProviderSocket();
  const ws = new FakeWebSocket();
  let call;
  attachDesktopSocket(ws, sessionId => {
    call = new HostRealtimeCall(fixture.ctx, fixture.config, sessionId, async url => {
      fixture.target = url;
      return provider;
    });
    return call;
  });
  ws.receive({ t: 'start', sessionId: 'session-1' });
  await waitFor(() => ws.sent.some(message => message.t === 'ready'))
    .catch(() => assert.fail(`Host did not become ready: ${JSON.stringify({ received: ws.sent, provider: provider.sent, config: call?.config })}`));
  call.connection.emit('transcript', { user: true, turn: 'turn-1', text: '你好', done: true });
  call.connection.emit('transcript', { user: false, turn: 'turn-1', reply: 'run-1', text: '你好，请讲。', done: true, final: true });
  return { ...fixture, ws, call, provider };
}

test('user memory automatically persists a hidden identity and sends it only to MOSS', async () => {
  const result = await startHostCall(true, 'none', fixture => {
    fixture.config.developer.memoryScope = 'user';
    fixture.config.developer.userId = '';
  });
  assert.match(result.identity.value, /^[0-9a-f-]{36}$/);
  assert.equal(result.identity.writes, 1);
  assert.equal(result.target.searchParams.get('user'), result.identity.value);
  assert.equal(result.call.connection.options.userId, result.identity.value);
  assert.equal(JSON.stringify(result.ws.sent).includes(result.identity.value), false);
});

test('session memory does not create a terminal identity', async () => {
  const result = await startHostCall();
  assert.equal(result.identity.writes, 0);
  assert.equal(result.target.searchParams.has('user'), false);
});

test('switching session and user memory preserves the same persistent identity', async () => {
  const fixture = hostFixture();
  async function connect() {
    const provider = new FakeProviderSocket();
    let target;
    const call = new HostRealtimeCall(fixture.ctx, fixture.config, 'session-1', async url => {
      target = url;
      return provider;
    });
    await call.start();
    const identity = call.connection.options.userId;
    await call.end();
    return { identity, target };
  }
  fixture.config.developer.memoryScope = 'user';
  const first = await connect();
  fixture.config.developer.memoryScope = 'session';
  const between = await connect();
  fixture.config.developer.memoryScope = 'user';
  const restored = await connect();
  assert.equal(restored.identity, first.identity);
  assert.equal(fixture.identity.writes, 1);
  assert.equal(between.target.searchParams.has('user'), false);
  assert.equal(restored.target.searchParams.get('user'), first.identity);
});

test('final speech is written before hangup, which only fills omissions and then closes', async () => {
  const { ws, events } = await startHostCall();
  await waitFor(() => events.length === 2);
  assert.equal(ws.sent.some(message => message.t === 'closed'), false);
  assert.equal(ws.sent.find(message => message.t === 'recorded').status, 'appended');
  ws.receive({ t: 'end' });
  await waitFor(() => ws.sent.some(message => message.t === 'closed'));
  const kinds = ws.sent.map(message => message.t);
  assert.ok(kinds.indexOf('recorded') < kinds.indexOf('closed'));
  assert.equal(events.length, 2);
  assert.deepEqual(events.map(event => event.type), ['user/message', 'assistant/message']);
  assert.equal(events[1].data.turn, 0);
  assert.equal(events[0].data.id.includes('realtime:'), true);
});

test('a failed durable flush reaches the browser before the call closes', async () => {
  const { ws, events } = await startHostCall(false);
  ws.receive({ t: 'end' });
  await waitFor(() => ws.sent.some(message => message.t === 'closed'));
  const failure = ws.sent.find(message => message.t === 'recordFailure');
  assert.equal(failure.code, 'transcript-flush-failed');
  assert.ok(ws.sent.findIndex(message => message.t === 'recordFailure') < ws.sent.findIndex(message => message.t === 'closed'));
  assert.equal(events.at(-1).type, 'assistant/message');
});

test('hangup keeps the child task running and later records only its parent summary', async () => {
  const starts = [];
  let release;
  const { ws, call, provider, events } = await startHostCall(true, 'client', fixture => {
    const originalGet = fixture.ctx.get.bind(fixture.ctx);
    const subagents = {
      resolveMaxDepth: () => 1,
      async startActivation(request) {
        starts.push(request);
        return {
          childId: 'child-session-1', name: 'agent-1',
          result: new Promise(resolve => {
            release = () => resolve({
              stopReason: 'completed', output: [{ type: 'text', text: '本地任务完成' }],
            });
          }),
        };
      },
    };
    fixture.ctx.get = name => name === 'subagents' ? subagents : originalGet(name);
  });
  await waitFor(() => events.length === 2);
  assert.equal(JSON.parse(provider.sent[0].packet).delegation.type, 'client');
  call.connection.acceptEvent('session.delegation.created', {
    delegation: { id: 'delegation-1', target: 'client' },
    objective: '整理当前会议结论', purpose: 'task', context: [{ role: 'user', content: '刚才的会议' }],
  });
  await waitFor(() => starts.length === 1);
  assert.equal(typeof starts[0].parent.session.append, 'function');
  assert.equal(starts[0].delivery, 'caller');
  assert.match(starts[0].prompt[0].text, /实时语音后台委派/);
  assert.match(starts[0].prompt[0].text, /整理当前会议结论/);
  ws.receive({ t: 'end' });
  await waitFor(() => ws.sent.some(message => message.t === 'closed'));
  assert.equal(call.delegation.stats.active, 1);
  assert.equal(starts[0].signal.aborted, false);
  assert.equal(events.length, 2);
  release();
  await waitFor(() => call.delegation.stats.active === 0);
  assert.equal(events.at(-1).type, 'user/message');
  assert.equal(events.at(-1).data.source.kind, 'subagent-settled');
  assert.equal(events.at(-1).data.source.senderSessionId, 'child-session-1');
  assert.match(events.at(-1).data.content[1].text, /本地任务完成/);
  assert.equal(starts[0].signal.aborted, false);
  assert.equal(provider.sent.some(item => typeof item.packet === 'string'
    && JSON.parse(item.packet).action === 'session.commentary.append'
    && JSON.parse(item.packet).status === 'completed'), false);
});
