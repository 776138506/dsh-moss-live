import { randomUUID } from 'node:crypto';

export class DelegationError extends Error {
  constructor(code) {
    super(code);
    this.name = 'DelegationError';
    this.code = code;
  }
}

const fail = code => new DelegationError(code);
const length = text => Array.from(text).length;
const publicText = value => typeof value === 'string' && value.trim() && length(value) <= 2000;

/** MOSS Client Delegation bridge owned by one realtime connection. */
export function createDelegationBridge(options) {
  if (typeof options?.run !== 'function' || typeof options?.send !== 'function') {
    throw fail('RUN_AND_SEND_REQUIRED');
  }
  const run = options.run;
  const send = options.send;
  const onError = options.onError || (() => {});
  const cancelGraceMs = options.cancelGraceMs ?? 5000;
  const executionTimeoutMs = options.executionTimeoutMs ?? 600000;
  const entries = new Map();
  const queue = [];
  const pending = new Map();
  const idleWaiters = new Set();
  let sessionId = options.sessionId;
  let active = 0;
  let closed = false;
  let detached = false;
  let writeChain = Promise.resolve();
  let closePromise;

  const notify = code => {
    if (detached) return;
    try { onError(fail(code)); } catch {}
  };
  const wake = () => {
    if (active || queue.length) return;
    for (const resolve of idleWaiters) resolve();
    idleWaiters.clear();
  };
  const clearPending = () => {
    for (const record of pending.values()) clearTimeout(record.timer);
    pending.clear();
  };
  const fatal = code => {
    if (closed) return;
    closed = true;
    clearPending();
    for (const entry of entries.values()) cancel(entry);
    queue.length = 0;
    wake();
    notify(code);
  };
  const cancel = entry => {
    if (entry.cancelled || entry.settled) return;
    entry.cancelled = true;
    entry.controller.abort(fail('TASK_CANCELLED'));
    for (const [id, record] of pending) {
      if (record.entry !== entry) continue;
      clearTimeout(record.timer);
      pending.delete(id);
    }
    if (!entry.started) entry.settled = true;
  };
  const append = (entry, content, status = 'in_progress', spoken = false) => {
    if (closed || entry.cancelled || entry.final) return false;
    if (!publicText(content)) throw fail('OUTPUT_MUST_BE_1_TO_2000_CHARACTERS');
    if (status !== 'in_progress') entry.final = true;
    if (detached) return true;
    const eventId = randomUUID();
    const frame = {
      action: spoken ? 'session.commentary.append' : 'session.thinking.append',
      event_id: eventId,
      delegation_id: entry.task.delegationId,
      content,
      status,
    };
    const record = { entry, timer: setTimeout(() => fatal('DELIVERY_UNCONFIRMED'), 15000) };
    record.timer.unref?.();
    pending.set(eventId, record);
    writeChain = writeChain.then(async () => {
      if (closed || detached || entry.cancelled) {
        clearTimeout(record.timer);
        pending.delete(eventId);
        return;
      }
      await send(frame);
    }).catch(() => { if (!detached) fatal('DELIVERY_FAILED'); });
    return true;
  };
  const whenIdle = () => !active && !queue.length
    ? Promise.resolve() : new Promise(resolve => idleWaiters.add(resolve));

  const pump = () => {
    while (!closed && !active && queue.length) {
      const entry = queue.shift();
      if (entry.cancelled || entry.settled) continue;
      active++;
      entry.started = true;
      entry.timer = setTimeout(() => {
        if (entry.cancelled || entry.settled) return;
        append(entry, '任务超过执行时限。', 'failed', true);
        entry.controller.abort(fail('EXECUTION_TIMEOUT'));
      }, executionTimeoutMs);
      entry.timer.unref?.();
      entry.promise = Promise.resolve().then(() => {
        entry.controller.signal.throwIfAborted();
        return run(entry.task, {
          signal: entry.controller.signal,
          limits: Object.freeze({ maxProgressBytes: 600, maxResultChars: 2000 }),
          reportProgress: (text, { spoken = false } = {}) => append(entry, text, 'in_progress', spoken),
        });
      }).then(result => {
        if (!entry.controller.signal.aborted) append(entry, result, 'completed', true);
      }).catch(() => {
        if (!entry.controller.signal.aborted) {
          notify('EXECUTOR_FAILED');
          append(entry, '本地任务执行失败。', 'failed', true);
        }
      }).finally(() => {
        entry.settled = true;
        clearTimeout(entry.timer);
        active--;
        pump();
        wake();
      });
    }
    wake();
  };

  const handle = frame => {
    if (closed || !frame || typeof frame !== 'object') return false;
    const data = frame.data ?? {};
    if (frame.action === 'session_attached') {
      if (typeof data.session_id !== 'string' || !data.session_id || data.delegation !== 'client') {
        throw fail('CLIENT_DELEGATION_REQUIRED');
      }
      if (sessionId && sessionId !== data.session_id) throw fail('SESSION_CHANGED');
      sessionId = data.session_id;
      return true;
    }
    if (frame.action === 'session.delegation.created') {
      if (!sessionId) throw fail('SESSION_NOT_ATTACHED');
      const source = data.delegation;
      if (typeof source?.id !== 'string' || !source.id || source.id.length > 256
        || (source.target !== undefined && source.target !== 'client')
        || typeof data.objective !== 'string' || !data.objective.trim() || length(data.objective) > 2000
        || !['task', 'reasoning'].includes(data.purpose)
        || (data.context !== undefined && !Array.isArray(data.context))) {
        throw fail('INVALID_DELEGATION');
      }
      const context = (data.context ?? []).map(line => {
        if (!line || typeof line.role !== 'string' || !line.role || line.role.length > 64
          || typeof line.content !== 'string' || length(line.content) > 600) {
          throw fail('INVALID_CONTEXT');
        }
        return Object.freeze({ role: line.role, content: line.content });
      });
      if (context.length > 6) throw fail('INVALID_CONTEXT');
      const task = Object.freeze({
        sessionId,
        delegationId: source.id,
        objective: data.objective,
        purpose: data.purpose,
        context: Object.freeze(context),
      });
      const signature = JSON.stringify(task);
      const previous = entries.get(task.delegationId);
      if (previous) {
        if (previous.signature !== signature) throw fail('DELEGATION_CONFLICT');
        return true;
      }
      const entry = {
        task, signature, controller: new AbortController(),
        started: false, settled: false, cancelled: false, final: false,
      };
      entries.set(task.delegationId, entry);
      if (active || queue.length) {
        if (queue.length >= 8) {
          append(entry, '本地任务队列已满。', 'failed', true);
          entry.settled = true;
          return true;
        }
        queue.push(entry);
      } else {
        queue.push(entry);
        pump();
      }
      return true;
    }
    if (frame.action === 'session.delegation.cancelled') {
      const entry = entries.get(data.delegation_id);
      if (entry) cancel(entry);
      for (let index = queue.length - 1; index >= 0; index--) {
        if (queue[index].cancelled) queue.splice(index, 1);
      }
      pump();
      return true;
    }
    if (['session.thinking.appended', 'session.commentary.appended'].includes(frame.action)
      || frame.action === 'error') {
      const eventId = frame.action === 'error' ? data.error?.client_event_id : data.client_event_id;
      const record = pending.get(eventId);
      if (!record) return false;
      clearTimeout(record.timer);
      pending.delete(eventId);
      if (frame.action === 'error') fatal('DELIVERY_REJECTED');
      return true;
    }
    return false;
  };

  return {
    handle,
    whenIdle,
    get sessionId() { return sessionId; },
    get closed() { return closed; },
    get stats() { return { active, queued: queue.length, pending: pending.size, tasks: entries.size }; },
    async flush() { await writeChain; },
    detach() {
      if (closed || detached) return;
      detached = true;
      clearPending();
    },
    close() {
      if (closePromise) return closePromise;
      closed = true;
      clearPending();
      for (const entry of entries.values()) cancel(entry);
      queue.length = 0;
      wake();
      closePromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(fail('CANCELLATION_UNCONFIRMED')), cancelGraceMs);
        whenIdle().then(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      closePromise.catch(() => {});
      return closePromise;
    },
  };
}

function taskPrompt(task) {
  const history = task.context.map(line => `${line.role}: ${line.content}`).join('\n');
  return [
    '请完成这个实时语音后台委派任务，并直接给出可向用户汇报的简洁结果。',
    `任务目标：${task.objective}`,
    history ? `通话上下文：\n${history}` : '',
  ].filter(Boolean).join('\n\n');
}

function outputText(blocks) {
  if (!Array.isArray(blocks)) return '';
  return blocks.filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text).join('\n').trim();
}

/** Keep only a compact native settlement notice in the parent, never the child's tool trace. */
async function appendParentSummary(ctx, parent, activation, task, text) {
  const session = parent.session;
  if (typeof session?.append !== 'function' || typeof ctx.get('sessions')?.flush !== 'function') {
    throw fail('LOCAL_SESSION_UNAVAILABLE');
  }
  const summary = `后台任务“${task.objective}”已完成。`;
  session.append('user/message', {
    id: `realtime-delegation-${randomUUID()}`,
    role: 'user',
    content: [
      { type: 'text', text: summary },
      { type: 'text', text: `结果摘要：\n${text}` },
      { type: 'text', text: `完整执行过程见子会话 ${activation.name}。` },
    ],
    source: {
      kind: 'subagent-settled', form: 'notice', summary,
      stopReason: 'completed', senderSessionId: activation.childId,
    },
  }, { surfaceOp: 'append' });
  if (!await ctx.get('sessions').flush(session)) throw fail('SUMMARY_FLUSH_FAILED');
}

/** Execute every MOSS task in its own official DSH child Session. */
export async function runDshDelegation(ctx, localSessionId, task, { signal, reportProgress }) {
  const controller = ctx.get('sessionController');
  const subagents = ctx.get('subagents');
  if (typeof controller?.resolveAgent !== 'function' || typeof subagents?.startActivation !== 'function') {
    throw fail('LOCAL_SESSION_UNAVAILABLE');
  }
  const found = await controller.resolveAgent(localSessionId);
  if (!found?.agent) throw fail('LOCAL_SESSION_UNAVAILABLE');
  signal.throwIfAborted();
  const maxDepth = typeof subagents.resolveMaxDepth === 'function' ? subagents.resolveMaxDepth() : undefined;
  const activation = await subagents.startActivation({
    provider: 'spawn',
    parent: found.agent,
    label: Array.from(task.objective.trim()).slice(0, 48).join('') || '实时语音后台任务',
    prompt: [{ type: 'text', text: taskPrompt(task) }],
    delivery: 'caller',
    signal,
    ...(maxDepth === undefined ? {} : { maxDepth }),
  });
  reportProgress('本地 DSH 已创建独立任务会话，正在处理。');
  const result = await activation.result;
  signal.throwIfAborted();
  if (result.stopReason !== 'completed') {
    throw fail(result.stopReason === 'aborted' ? 'TASK_CANCELLED' : 'LOCAL_TASK_FAILED');
  }
  const text = outputText(result.output);
  if (!text) throw fail('LOCAL_TASK_EMPTY_RESULT');
  const publicResult = Array.from(text).slice(0, 2000).join('');
  try {
    await appendParentSummary(ctx, found.agent, activation, task, publicResult);
  } catch (error) {
    ctx.logger?.warn?.(`realtime delegation result remains in child Session ${activation.childId}: ${error.message}`);
  }
  return publicResult;
}
