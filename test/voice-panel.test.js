import assert from 'node:assert/strict';
import test from 'node:test';
import { Config, runtimeConfig } from '../lib/config.js';
import { registerVoicePanel } from '../lib/voice-panel.js';

test('native voice panel previews first and writes only conversation.voiceName through configEditor', async () => {
  let panel;
  let media;
  let edited = '';
  const raw = Config({ conversation: { voiceName: 'old-voice' } });
  const entry = { options: { name: 'dsh-realtime-assistant' } };
  const ctx = {
    dshGo: {
      panel(id, definition) { assert.equal(id, 'voices'); panel = definition; },
      media(id, handler) { assert.equal(id, 'voice-preview'); media = handler; },
    },
    get(name) {
      if (name !== 'configEditor') return;
      return {
        entries: () => [entry], canWrite: () => true,
        edit: async (_entry, update) => { edited = update(raw).conversation.voiceName; },
      };
    },
  };
  const voices = {
    list: async () => ({ voices: [{ id: 'voice-a', name: '小莫' }] }),
    beginPreview: id => { assert.equal(id, 'voice-a'); return 'preview-key'; },
    media: key => ({ body: key }),
  };
  registerVoicePanel(ctx, raw, voices);
  const view = await panel.view({}, { locale: 'zh-CN', components: ['gallery', 'form'] });
  assert.equal(view.v, 2);
  assert.deepEqual(view.children[2].items, { $: 'data.voiceCards' });
  let data;
  await panel.data({}, value => { data = value; }, { locale: 'zh-CN' });
  assert.equal(data.voiceCards[0].src, 'asset:avatars/voice-0.png');
  assert.equal(data.voiceCards[0].action.id, 'preview');
  const effects = panel.actions.preview({}, { value: { id: 'voice-a', name: '小莫' }, locale: 'zh-CN' });
  assert.deepEqual(effects[0], {
    type: 'audio', op: 'play', instance: 'voice-preview', src: 'media:voice-preview', key: 'preview-key',
  });
  await panel.actions.use({}, { locale: 'zh-CN' });
  assert.equal(edited, 'voice-a');
  assert.equal(runtimeConfig(raw).conversation.voiceName, 'old-voice');
  assert.equal((await media({}, { key: 'preview-key' })).body, 'preview-key');
  await panel.actions.default({}, { locale: 'zh-CN' });
  assert.equal(edited, '');
});

test('older native clients receive a v1 list and cannot submit an unsupported custom form', async () => {
  let panel;
  const ctx = {
    dshGo: { panel(_id, definition) { panel = definition; }, media() {} },
    get() {},
  };
  registerVoicePanel(ctx, Config({}), {
    list: async () => ({ voices: [{ id: 'voice-a', name: '小莫' }] }),
    beginPreview: () => 'key', media() {},
  });
  const view = await panel.view({}, { locale: 'zh-CN', components: [] });
  assert.equal(view.v, 1);
  assert.equal(view.children[2].type, 'list');
  assert.equal(view.children.some(child => child.type === 'form'), false);
});
