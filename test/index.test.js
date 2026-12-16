import assert from 'node:assert/strict';
import test from 'node:test';
import { apply } from '../lib/index.js';

test('mobile realtime registration does not require a desktop web server', () => {
  let realtime;
  const ctx = {
    inject(deps, callback) {
      if (deps.includes('webServer')) return;
      if (deps.includes('dshGo')) callback({ dshGo: { realtime(handler) { realtime = handler; } } });
    },
  };
  apply(ctx, {});
  assert.equal(typeof realtime, 'function');
});
