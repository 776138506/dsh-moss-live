import assert from 'node:assert/strict';
import test from 'node:test';
import { appendRealtimeTranscript, TranscriptError, TranscriptLog } from '../lib/transcripts.js';

function fixture() {
  const events = [];
  const session = {
    snapshotEvents: () => events.map((data, index) => ({ ...data, seq: index })),
    append: (type, data, options) => events.push({ type, data, options }),
  };
  const agent = {
    session, status: 'idle', runs: 0,
    async runMaintenance(task) {
      if (agent.status !== 'idle') throw new Error('busy');
      this.runs++;
      return task(new AbortController().signal);
    },
  };
  const ctx = {
    get(name) {
      return {
        sessionController: { resolveAgent: async () => ({ agent }) },
        agents: { get: () => agent, turnBoundaryOf: () => ({ lastTurn: events.filter(e => e.type === 'turn/start').length }) },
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

test('records native chat and Trajectory events without invoking a model or private plugin records', async () => {
  const { ctx, agent, events } = fixture();
  assert.deepEqual(await appendRealtimeTranscript(ctx, input()), { ok: true, status: 'appended' });
  assert.deepEqual(events.map(event => event.type), [
    'turn/start', 'step/start', 'user/message', 'assistant/message', 'step/end', 'turn/end',
  ]);
  assert.equal(events[0].data.turn, 1);
  assert.deepEqual(events[2].options, { surfaceOp: 'append' });
  assert.deepEqual(events[3].options, { surfaceOp: 'append' });
  assert.equal(events[3].data.interrupted, true);
  assert.equal(events[3].data.message.source.provider, 'moss_live');
  assert.equal(events.some(event => event.type.startsWith('plugin:') || event.type === 'tool/call'), false);
  assert.equal(agent.runs, 1);
  assert.equal(Object.hasOwn(agent, 'prompt'), false);
});

test('deduplicates each role and never starts a second model turn', async () => {
  const { ctx, agent, events } = fixture();
  await appendRealtimeTranscript(ctx, input());
  assert.deepEqual(await appendRealtimeTranscript(ctx, input()), { ok: true, status: 'duplicate' });
  assert.equal(events.length, 6);
  assert.equal(agent.runs, 1);
});

test('refuses active Sessions and invalid text', async () => {
  const { ctx, agent, events } = fixture();
  agent.status = 'running';
  await assert.rejects(appendRealtimeTranscript(ctx, input()), error => error.code === 'session-active');
  assert.equal(events.length, 0);
  agent.status = 'idle';
  const bad = input();
  bad.turns[0].user = 'bad\0text';
  await assert.rejects(appendRealtimeTranscript(ctx, bad), error => error instanceof TranscriptError && error.status === 400);
});

test('rejects an empty call instead of fabricating a trajectory message', async () => {
  const { ctx, agent, events } = fixture();
  const empty = { ...input(), turns: [] };
  await assert.rejects(appendRealtimeTranscript(ctx, empty), error => error instanceof TranscriptError && error.status === 400);
  assert.equal(events.length, 0);
  assert.equal(agent.runs, 0);
});

test('drops a disconnected caller before maintenance', async () => {
  const { ctx, agent } = fixture();
  assert.deepEqual(await appendRealtimeTranscript(ctx, input(), () => false), { ok: true, status: 'dropped' });
  assert.equal(agent.runs, 0);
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
