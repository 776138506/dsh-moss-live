import assert from 'node:assert/strict';
import test from 'node:test';
import { apply } from '../lib/index.js';

test('mobile realtime registration does not require a desktop web server', () => {
  let realtime;
  const ctx = {
    inject(deps, callback) {
      if (deps.includes('webServer')) return;
      if (deps.includes('dshGo')) callback({
        dshGo: { realtime(handler) { realtime = handler; }, panel() {}, media() {} },
        get() {},
      });
    },
  };
  apply(ctx, {});
  assert.equal(typeof realtime, 'function');
});

test('keeps generated Schema settings available to DSH Go and desktop clients', () => {
  const requested = [];
  const ctx = { inject(deps) { requested.push(deps); } };
  apply(ctx, {});
  assert.equal(requested.some(deps => deps.includes('settings')), false);
});
