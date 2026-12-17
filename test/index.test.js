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

test('desktop configuration opts out of a duplicate generated settings page', () => {
  const fiber = {};
  let effect;
  let configured;
  const ctx = {
    fiber,
    inject(deps, callback) {
      if (deps.includes('settings')) {
        callback({
          settings: { configure(options, owner) { configured = { options, owner }; } },
          effect(callback) { effect = callback; },
        });
      }
    },
  };
  apply(ctx, {});
  effect();
  assert.deepEqual(configured, { options: { auto: false }, owner: fiber });
});
