import assert from 'node:assert/strict';
import test from 'node:test';
import { createDelegationBridge, DelegationError, runDshDelegation } from '../lib/delegation.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const attached = { action: 'session_attached', data: { session_id: 'moss-session', delegation: 'client' } };
const created = (id = 'delegation-1') => ({
  action: 'session.delegation.created',
  data: { delegation: { id, target: 'client' }, objective: '完成任务', purpose: 'task', context: [] },
});

test('bridge reports progress and completion once and acknowledges public writes', async () => {
  const sent = [];
  let release;
  let runs = 0;
  const bridge = createDelegationBridge({
    send(frame) { sent.push(frame); },
    async run(_task, { reportProgress }) {
      runs++;
      reportProgress('正在处理');
      return new Promise(resolve => { release = resolve; });
    },
  });
  bridge.handle(attached);
  bridge.handle(created());
  await tick();
  assert.equal(runs, 1);
  assert.equal(sent[0].action, 'session.thinking.append');
  assert.equal(sent[0].status, 'in_progress');
  bridge.handle({ action: 'session.thinking.appended', data: { client_event_id: sent[0].event_id } });
  assert.equal(bridge.stats.pending, 0);
  bridge.handle(created());
  await tick();
  assert.equal(runs, 1);
  release('任务完成');
  await bridge.whenIdle();
  await bridge.flush();
  assert.equal(sent.at(-1).action, 'session.commentary.append');
  assert.equal(sent.at(-1).status, 'completed');
  assert.equal(sent.at(-1).content, '任务完成');
  await bridge.close();
});

test('cancelling a task aborts the executor and close waits for settlement', async () => {
  let aborted = false;
  let runs = 0;
  const bridge = createDelegationBridge({
    send() {},
    run(_task, { signal }) {
      runs++;
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => {
        aborted = true;
        reject(signal.reason);
      }, { once: true }));
    },
  });
  bridge.handle(attached);
  bridge.handle(created());
  await tick();
  bridge.handle({ action: 'session.delegation.cancelled', data: { delegation_id: 'delegation-1' } });
  await bridge.close();
  assert.equal(runs, 1);
  assert.equal(aborted, true);
  assert.equal(bridge.stats.active, 0);
});

test('bridge rejects attachments that did not negotiate client delegation', () => {
  const bridge = createDelegationBridge({ run: async () => 'ok', send() {} });
  assert.throws(() => bridge.handle({ action: 'session_attached', data: { session_id: 'moss-session' } }),
    error => error instanceof DelegationError && error.code === 'CLIENT_DELEGATION_REQUIRED');
});

function localDelegationFixture() {
  const events = [];
  const starts = [];
  const parent = {
    session: {
      append: (type, data, options) => events.push({ type, data, options }),
    },
  };
  const subagents = {
    resolveMaxDepth: () => 1,
    async startActivation(request) {
      starts.push(request);
      const childId = `child-${starts.length}`;
      return {
        childId,
        name: `agent-${starts.length}`,
        result: Promise.resolve({
          stopReason: 'completed', output: [{ type: 'text', text: `任务 ${childId} 完成` }],
        }),
      };
    },
  };
  const ctx = {
    get(name) {
      return {
        sessionController: { resolveAgent: async () => ({ agent: parent }) },
        subagents,
        sessions: { flush: async () => true },
      }[name];
    },
  };
  return { ctx, events, starts };
}

test('local runner passes cancellation to the official child activation', async () => {
  const controller = new AbortController();
  let start;
  const parent = { session: { append() {} } };
  const subagents = {
    async startActivation(request) {
      start = request;
      return {
        childId: 'child-1', name: 'agent-1',
        result: new Promise(resolve => request.signal.addEventListener('abort', () => resolve({
          stopReason: 'aborted', output: [],
        }), { once: true })),
      };
    },
  };
  const ctx = { get(name) {
    return name === 'sessionController' ? { resolveAgent: async () => ({ agent: parent }) }
      : name === 'subagents' ? subagents : undefined;
  } };
  const task = { sessionId: 'moss-session', delegationId: 'delegation-1', objective: '任务', purpose: 'task', context: [] };
  const running = runDshDelegation(ctx, 'session-1', task, { signal: controller.signal, reportProgress() {} });
  for (let index = 0; index < 10 && !start; index++) await tick();
  controller.abort(new DelegationError('TASK_CANCELLED'));
  await assert.rejects(running, error => error.code === 'TASK_CANCELLED');
  assert.equal(start.signal, controller.signal);
  assert.equal(start.delivery, 'caller');
});

test('detach stops speech callbacks but neither cancels nor waits for local work', async () => {
  const sent = [];
  let release;
  let aborted = false;
  let result;
  const bridge = createDelegationBridge({
    send(frame) { sent.push(frame); },
    run(_task, { signal, reportProgress }) {
      signal.addEventListener('abort', () => { aborted = true; }, { once: true });
      reportProgress('本地处理中');
      return new Promise(resolve => { release = value => { result = value; resolve(value); }; });
    },
  });
  bridge.handle(attached);
  bridge.handle(created());
  await tick();
  bridge.detach();
  assert.equal(bridge.stats.active, 1);
  assert.equal(aborted, false);
  release('本地任务完成');
  await bridge.whenIdle();
  await bridge.flush();
  assert.equal(result, '本地任务完成');
  assert.equal(aborted, false);
  assert.equal(sent.some(frame => frame.status === 'completed'), false);
  assert.equal(bridge.stats.active, 0);
  await bridge.close();
});

test('each delegation gets a distinct official child and only a summary returns to the parent', async () => {
  const { ctx, events, starts } = localDelegationFixture();
  const task = id => ({
    sessionId: 'moss-session', delegationId: id, objective: `目标 ${id}`, purpose: 'task', context: [],
  });
  const first = await runDshDelegation(ctx, 'session-1', task('delegation-1'), {
    signal: new AbortController().signal, reportProgress() {},
  });
  const second = await runDshDelegation(ctx, 'session-1', task('delegation-2'), {
    signal: new AbortController().signal, reportProgress() {},
  });
  assert.equal(first, '任务 child-1 完成');
  assert.equal(second, '任务 child-2 完成');
  assert.equal(starts.length, 2);
  assert.notEqual(starts[0].parent, undefined);
  assert.equal(starts[0].provider, 'spawn');
  assert.equal(starts[0].maxDepth, 1);
  assert.notEqual(starts[0].prompt[0].text, starts[1].prompt[0].text);
  assert.deepEqual(events.map(event => event.data.source.senderSessionId), ['child-1', 'child-2']);
  assert.deepEqual(events.map(event => event.data.source.kind), ['subagent-settled', 'subagent-settled']);
  assert.match(events[0].data.content[1].text, /任务 child-1 完成/);
  assert.equal(events.some(event => event.type === 'tool/call'), false);
});

test('the bridge deduplicates one task id and never reuses its child for another task', async () => {
  const { ctx, starts } = localDelegationFixture();
  const sent = [];
  const bridge = createDelegationBridge({
    send(frame) { sent.push(frame); },
    run: (task, context) => runDshDelegation(ctx, 'session-1', task, context),
  });
  bridge.handle(attached);
  bridge.handle(created('delegation-1'));
  await bridge.whenIdle();
  bridge.handle(created('delegation-1'));
  bridge.handle(created('delegation-2'));
  await bridge.whenIdle();
  await bridge.flush();
  assert.equal(starts.length, 2);
  assert.equal(sent.filter(frame => frame.status === 'completed').length, 2);
  await bridge.close();
});
