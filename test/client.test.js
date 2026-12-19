import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { MOSS_VOICES } from '../lib/config.js';

function loadClient(React) {
  let definition;
  const window = { __ModuleLoader__: { load(value) { definition = value; } } };
  const filename = new URL('../lib/client.js', import.meta.url);
  vm.runInNewContext(readFileSync(filename, 'utf8'), { window }, { filename: filename.pathname });
  return definition.factory(() => React);
}

test('browser client contributes shared settings and a microphone left of the session panel', () => {
  const React = {
    createElement() {}, useEffect() {}, useRef() {}, useState() {}, useSyncExternalStore() {},
  };
  const plugin = loadClient(React);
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

test('desktop settings share the static voice enum and collapse only developer controls', async () => {
  const hooks = [];
  let cursor = 0;
  let effects = [];
  const same = (a, b) => a && b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  const React = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useRef(initial) { const index = cursor++; hooks[index] ||= { current: initial }; return hooks[index]; },
    useState(initial) {
      const index = cursor++;
      if (!(index in hooks)) hooks[index] = typeof initial === 'function' ? initial() : initial;
      return [hooks[index], next => { hooks[index] = typeof next === 'function' ? next(hooks[index]) : next; }];
    },
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    useEffect(callback, deps) {
      const index = cursor++;
      if (!same(hooks[index]?.deps, deps)) effects.push({ index, callback, deps });
    },
  };
  const plugin = loadClient(React);
  const entries = [];
  const operations = [];
  const snapshot = {
    status: 'ready', writable: true, revision: '1',
    value: {
      enabled: true,
      persona: { name: '', aliases: '', prompt: '' },
      conversation: {
        instructions: '', scenarioPreset: 'normal', scenarioDescription: '', replyLanguage: 'auto',
        mossVoiceName: MOSS_VOICES[0].id, memoryScope: 'session', userId: '',
      },
      voice: { mossVoiceName: MOSS_VOICES[0].id },
      developer: {
        protocol: 'openai_realtime', openaiEndpoint: 'wss://hidden.example', openaiModel: 'hidden-model',
        mossEndpoint: '', mossModel: '', memoryScope: 'session', userId: '', speed: 1,
        volumeDb: 0, idleTimeoutS: 0, wakePolicy: 'speech', delegation: 'client', outputRate: 48000, deliveryLeadMs: 0,
      },
    },
  };
  const form = {
    subscribe: () => () => {}, getSnapshot: () => snapshot,
    mutate: async ops => { operations.push(ops); return true; },
  };
  plugin.apply({
    slots: {
      inject(_name, register) { return register(); },
      register(options, component) { entries.push({ options, component }); return () => {}; },
    },
    configForms: { get: () => form, describe: () => ({ ensure() {} }) },
    remote: { credentials: { describe: async () => ({ ok: true, value: {} }), set: async () => ({ ok: true }) } },
  });

  const expand = node => {
    if (Array.isArray(node)) return node.map(expand);
    if (!node || typeof node !== 'object') return node;
    if (typeof node.type === 'function') return expand(node.type({ ...node.props }));
    return { ...node, props: { ...node.props, children: (node.props?.children || []).map(expand) } };
  };
  const render = () => {
    cursor = 0; effects = [];
    const tree = expand(entries[0].component());
    for (const effect of effects) { hooks[effect.index] = { deps: effect.deps }; effect.callback(); }
    return tree;
  };
  const walk = (node, found = []) => {
    if (Array.isArray(node)) { for (const child of node) walk(child, found); return found; }
    if (!node || typeof node !== 'object') return found;
    found.push(node);
    walk(node.props?.children || [], found);
    return found;
  };
  const strings = node => {
    if (typeof node === 'string') return [node];
    if (Array.isArray(node)) return node.flatMap(strings);
    if (!node || typeof node !== 'object') return [];
    return strings(node.props?.children || []);
  };
  render();
  let tree = render();
  const visible = strings(tree).join('\n');
  assert.equal(visible.includes('高级设置'), false);
  assert.equal(visible.includes('实时协议'), false);
  assert.equal(visible.toLowerCase().includes('openai'), false);
  assert.equal(visible.includes('内部字段'), false);
  assert.equal(visible.includes('稳定终端用户 ID'), false);
  for (const voice of MOSS_VOICES) assert.equal(visible.includes(voice.name), true);
  assert.equal(walk(tree).filter(node => node.type === 'details').length, 1);

  const voice = walk(tree).find(node => node.type === 'select' && node.props.value === MOSS_VOICES[0].id);
  voice.props.onChange({ target: { value: MOSS_VOICES[1].id } });
  tree = render();
  const delegation = walk(tree).find(node => node.type === 'select' && node.props.value === 'client');
  delegation.props.onChange({ target: { value: 'none' } });
  tree = render();
  const save = walk(tree).find(node => node.type === 'button' && node.props.children.includes('保存设置'));
  await save.props.onClick();
  const ops = operations.flat();
  assert.ok(ops.some(op => op.path.join('.') === 'voice.mossVoiceName' && op.value === MOSS_VOICES[1].id));
  assert.ok(ops.some(op => op.path.join('.') === 'developer.delegation' && op.value === 'none'));
  assert.equal(ops.some(op => op.path.join('.') === 'developer.protocol'), false);
  assert.equal(ops.some(op => op.path.join('.').toLowerCase().includes('openai')), false);
});
