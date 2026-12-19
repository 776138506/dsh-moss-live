import assert from 'node:assert/strict';
import test from 'node:test';
import {
  Config, MOSS_ENDPOINT, MOSS_MODEL, MOSS_VOICES,
  buildSessionUpdate, mossOptions, runtimeConfig,
} from '../lib/config.js';

const labels = schema => schema.list.map(option => [option.value, option.meta.description]);

test('native Schema matches the approved expanded groups and MOSS-only controls', () => {
  const schema = Config.dict;
  assert.deepEqual(labels(schema.conversation.dict.scenarioPreset), [
    ['cautious', '谨慎'], ['normal', '默认'], ['eager', '积极'],
  ]);
  assert.deepEqual(labels(schema.developer.dict.wakePolicy), [
    ['speech', '语音'], ['speech_and_vision', '语音和视频'], ['none', '关闭'],
  ]);
  assert.deepEqual(labels(schema.developer.dict.delegation), [
    ['none', '关闭'], ['client', '本地 DSH Go'], ['server', 'MOSS 平台沙箱'],
  ]);
  assert.equal(schema.persona.meta.description, '人设');
  assert.equal(schema.conversation.meta.description, '对话');
  assert.equal(schema.voice.meta.description, '音色');
  assert.equal(schema.developer.meta.collapse, true);
  assert.notEqual(schema.persona.meta.collapse, true);
  assert.notEqual(schema.conversation.meta.collapse, true);
  assert.notEqual(schema.voice.meta.collapse, true);
  assert.equal(schema.developer.dict.protocol.meta.hidden, true);
  assert.equal(schema.developer.dict.openaiEndpoint.meta.hidden, true);
  assert.equal(schema.developer.dict.openaiModel.meta.hidden, true);
  assert.equal(schema.conversation.dict.voiceName.meta.hidden, true);
  assert.equal(schema.conversation.dict.memoryScope.meta.hidden, true);
  assert.notEqual(schema.developer.dict.memoryScope.meta.hidden, true);
  assert.equal(schema.developer.dict.userId.meta.hidden, true);
});

test('voice enum contains only public MOSS voices verified for realtime calls', () => {
  const options = labels(Config.dict.voice.dict.mossVoiceName);
  assert.equal(options.length, 4);
  assert.deepEqual(options[0], ['', '服务默认']);
  assert.deepEqual(options.slice(1), MOSS_VOICES.map(voice => [voice.id, voice.name]));
  assert.equal(new Set(MOSS_VOICES.map(voice => voice.id)).size, 3);
  assert.ok(MOSS_VOICES.every(voice => /^[0-9a-f-]{36}$/.test(voice.id) && !voice.id.includes('voice_id')));
  assert.equal(options.some(([, label]) => label === 'Alice'), false);
});

test('verified voices pass through and incompatible saved voices use the service default', () => {
  const selected = MOSS_VOICES[2].id;
  const normalized = Config({ voice: { mossVoiceName: selected } });
  assert.equal(mossOptions(runtimeConfig(normalized)).voiceName, selected);
  const legacy = runtimeConfig({ conversation: { mossVoiceName: selected } });
  assert.equal(mossOptions(legacy).voiceName, selected);
  const incompatible = runtimeConfig({ voice: { mossVoiceName: '2c0f7740-d9d6-4b1c-a322-3a8c7fcaf97a' } });
  assert.equal(mossOptions(incompatible).voiceName, '');
});

test('runtime defaults to MOSS and local DSH delegation', () => {
  const config = runtimeConfig(Config({ enabled: true }));
  assert.deepEqual(Object.keys(config.conversation).sort(), [
    'instructions', 'replyLanguage', 'scenarioDescription', 'scenarioPreset', 'voiceName',
  ]);
  const options = mossOptions(config);
  assert.equal(options.endpoint, MOSS_ENDPOINT);
  assert.equal(options.model, MOSS_MODEL);
  assert.equal(options.delegation, 'client');
  assert.equal(options.memoryScope, 'session');
  assert.equal(options.voiceName, '');
  assert.equal(options.session.scenario.preset, 'normal');
});

test('legacy values migrate without exposing protocol switching and explicit new blanks win', () => {
  const legacy = runtimeConfig({
    developer: {
      protocol: 'openai_realtime', endpoint: 'wss://moss.example/v1/realtime', model: 'moss-custom',
      openaiEndpoint: 'wss://openai.example/v1/realtime', openaiModel: 'openai-custom',
    },
    conversation: {
      voiceName: 'older-voice', mossVoiceName: MOSS_VOICES[0].id, openaiVoiceName: 'marin',
      memoryScope: 'user', userId: 'legacy-user',
    },
  });
  assert.equal(mossOptions(legacy).endpoint, 'wss://moss.example/v1/realtime');
  assert.equal(mossOptions(legacy).model, 'moss-custom');
  assert.equal(mossOptions(legacy).voiceName, MOSS_VOICES[0].id);
  assert.equal(mossOptions(legacy).memoryScope, 'user');
  assert.equal(mossOptions(legacy).userId, 'legacy-user');

  const current = runtimeConfig({
    voice: { mossVoiceName: '' },
    developer: { mossEndpoint: '', mossModel: '', memoryScope: 'session', userId: '' },
    conversation: { mossVoiceName: MOSS_VOICES[0].id, memoryScope: 'user', userId: 'legacy-user' },
  });
  assert.equal(mossOptions(current).endpoint, MOSS_ENDPOINT);
  assert.equal(mossOptions(current).model, MOSS_MODEL);
  assert.equal(mossOptions(current).voiceName, '');
  assert.equal(mossOptions(current).memoryScope, 'session');
  assert.equal(mossOptions(current).userId, '');
});

test('session update uses official MOSS fields and no fabricated emotion option', () => {
  const config = runtimeConfig({
    persona: { name: '小莫', aliases: '莫莫, 助手', prompt: '温和、冷静' },
    conversation: {
      instructions: '会议中简洁回答', scenarioPreset: 'cautious', scenarioDescription: '多人会议', replyLanguage: 'zh',
    },
    developer: { idleTimeoutS: 15, wakePolicy: 'speech', speed: 1, volumeDb: 0, deliveryLeadMs: 0 },
  });
  const session = buildSessionUpdate(config);
  assert.deepEqual(session.persona.aliases, ['莫莫', '助手']);
  assert.equal(session.scenario.preset, 'cautious');
  assert.equal(Object.hasOwn(session, 'emotion'), false);
  const wire = mossOptions(config);
  assert.equal(wire.output.speed, 1);
  assert.equal(Object.hasOwn(wire.output, 'deliveryLeadMs'), false);
});
