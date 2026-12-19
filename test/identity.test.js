import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveTerminalUserId } from '../lib/identity.js';

function fixture(stored) {
  const writes = [];
  let reads = 0;
  const ctx = {
    credentials: {
      resolve: async () => { reads++; return stored ? { value: stored } : undefined; },
      set: async (ref, value) => { writes.push({ ref: String(ref), value }); stored = value; },
    },
  };
  return { ctx, writes, reads: () => reads, stored: () => stored };
}

test('a blank identity generates one durable UUID and reuses it across calls', async () => {
  const state = fixture('');
  const first = await resolveTerminalUserId(state.ctx);
  const second = await resolveTerminalUserId(state.ctx);
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(second, first);
  assert.equal(state.stored(), first);
  assert.equal(state.reads(), 1);
  assert.deepEqual(state.writes, [{ ref: 'DSH_REALTIME_ASSISTANT_USER_ID', value: first }]);
});

test('a stored identity is reused without another write', async () => {
  const state = fixture('existing-terminal');
  assert.equal(await resolveTerminalUserId(state.ctx), 'existing-terminal');
  assert.equal(state.writes.length, 0);
});

test('a legacy configured identity is migrated without changing memory identity', async () => {
  const state = fixture('');
  assert.equal(await resolveTerminalUserId(state.ctx, 'legacy-terminal'), 'legacy-terminal');
  assert.equal(state.stored(), 'legacy-terminal');
});

test('concurrent calls share the same identity initialization', async () => {
  const state = fixture('');
  const ids = await Promise.all(Array.from({ length: 8 }, () => resolveTerminalUserId(state.ctx)));
  assert.equal(new Set(ids).size, 1);
  assert.equal(state.writes.length, 1);
});
