import assert from 'node:assert/strict';
import test from 'node:test';
import { appendRealtimeTranscript, TranscriptError, TranscriptLog } from '../lib/transcripts.js';

function fixture() {
  const events = [];
  const session = {
    snapshotEvents: () => events.map((data, index) => ({ ...data, seq: index })),
    append: (type, data, options) => events.push({ type, data, options }),
  };
  const agent = { session, status: 'idle' };
  const ctx = {
    get(name) {
      return {
        sessionController: { resolveAgent: async () => ({ agent }) },
        agents: { get: () => agent },
        sessions: { flush: async () => true },
      }[name];
    },
  };
  return { ctx, agent, events };
}

const input = () => ({
  sessionId: 'session-1', callId: 'call-1', source: { provider: 'moss_live', model: 'moss-live-1.1' },
  turns: [{ id: 'turn-1', user: '你好', assistant: '你好，请讲。', cut: true }],
});

test('records native external messages without invoking a model or manufacturing Agent events', async () => {
  const { ctx, agent, events } = fixture();
  assert.deepEqual(await appendRealtimeTranscript(ctx, input()), { ok: true, status: 'appended' });
  assert.deepEqual(events.map(event => event.type), ['user/message', 'assistant/message']);
  assert.equal(events[1].data.turn, 0);
  assert.equal(events[1].data.step, 1);
  assert.deepEqual(events[1].data.stream, []);
  assert.deepEqual(events[0].options, { surfaceOp: 'append' });
  assert.deepEqual(events[1].options, { surfaceOp: 'append' });
  assert.equal(events[1].data.interrupted, true);
  assert.equal(events[1].data.message.source.provider, 'moss_live');
  assert.equal(events.some(event => event.type.startsWith('turn/') || event.type.startsWith('step/')), false);
  assert.equal(events.some(event => event.type.startsWith('plugin:') || event.type === 'tool/call'), false);
  assert.equal(Object.hasOwn(agent, 'prompt'), false);
});

test('deduplicates each role and never starts a second model turn', async () => {
  const { ctx, events } = fixture();
  await appendRealtimeTranscript(ctx, input());
  assert.deepEqual(await appendRealtimeTranscript(ctx, input()), { ok: true, status: 'duplicate' });
  assert.equal(events.length, 2);
});

test('writes beside running Agent work without entering its Turn or Step', async () => {
  const { ctx, agent, events } = fixture();
  agent.status = 'running';
  events.push(
    { type: 'turn/start', data: { turn: 4 } },
    { type: 'step/start', data: { turn: 4, step: 1 } },
    { type: 'assistant/message', data: { turn: 0, step: 7, message: { id: 'screen:s:old' } } },
  );
  const next = input();
  next.turns.push({ id: 'turn-2', user: '下一句', assistant: '下一条回复' });
  assert.deepEqual(await appendRealtimeTranscript(ctx, next), { ok: true, status: 'appended' });
  assert.deepEqual(events.slice(3).map(event => [event.type, event.data.turn, event.data.step]), [
    ['user/message', undefined, undefined], ['assistant/message', 0, 8],
    ['user/message', undefined, undefined], ['assistant/message', 0, 9],
  ]);
  assert.equal(agent.status, 'running');
  const bad = input();
  bad.turns[0].user = 'bad\0text';
  await assert.rejects(appendRealtimeTranscript(ctx, bad), error => error instanceof TranscriptError && error.status === 400);
});

test('rejects an empty call instead of fabricating a message', async () => {
  const { ctx, events } = fixture();
  const empty = { ...input(), turns: [] };
  await assert.rejects(appendRealtimeTranscript(ctx, empty), error => error instanceof TranscriptError && error.status === 400);
  assert.equal(events.length, 0);
});

test('TranscriptLog keeps final text, pairs replies and preserves cuts', () => {
  const log = new TranscriptLog();
  log.accept({ user: true, turn: 't1', text: '你', done: false });
  log.accept({ user: true, turn: 't1', text: '你好', done: true });
  log.accept({ user: false, turn: 't1', reply: 'r1', text: '你', done: false });
  log.accept({ user: false, turn: 't1', reply: 'r1', text: '你好呀', done: true, cut: true });
  log.accept({ user: false, turn: 't1', reply: 'r1', text: '你好呀', done: true });
  assert.deepEqual(log.snapshot(), [{ id: 'turn-1', user: '你好', assistant: '你好呀', cut: true }]);
});
