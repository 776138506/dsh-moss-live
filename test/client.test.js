import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

test('browser client contributes shared settings and a microphone left of the session panel', () => {
  let definition;
  const window = { __ModuleLoader__: { load(value) { definition = value; } } };
  const filename = new URL('../lib/client.js', import.meta.url);
  vm.runInNewContext(readFileSync(filename, 'utf8'), { window }, { filename: filename.pathname });
  const React = {
    createElement() {}, useEffect() {}, useRef() {}, useState() {}, useSyncExternalStore() {},
  };
  const plugin = definition.factory(() => React);
  const entries = [];
  const ctx = {
    slots: {
      inject(_name, register) { return register(); },
      register(options, component) { entries.push({ options, component }); return () => {}; },
    },
  };
  plugin.apply(ctx);
  assert.deepEqual([...plugin.inject], ['slots', 'connection', 'configForms', 'remote', 'remote.credentials']);
  assert.deepEqual(entries.map(entry => entry.options.name), [
    'settings.section', 'conversation.session.header.utilities',
  ]);
  assert.equal(entries[0].options.id, 'dsh-realtime-assistant:settings');
  assert.equal(entries[1].options.id, 'dsh-realtime-assistant:realtime');
  assert.equal(entries[1].options.order, -20);
});
