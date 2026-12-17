import assert from 'node:assert/strict';
import test from 'node:test';
import {
  Config, MOSS_ENDPOINT, MOSS_MODEL, OPENAI_ENDPOINT, OPENAI_MODEL,
  mossOptions, openAIOptions, openAIInstructions, runtimeConfig,
} from '../lib/config.js';

const labels = schema => schema.list.map(option => [option.value, option.meta.description]);

test('native Schema keeps protocol values in English and displays Chinese labels', () => {
  const schema = Config.dict;
  assert.deepEqual(labels(schema.conversation.dict.scenarioPreset), [
    ['normal', '默认'], ['eager', '积极'], ['cautious', '谨慎'],
  ]);
  assert.deepEqual(labels(schema.developer.dict.protocol), [
    ['moss_live', 'MOSS Live'], ['openai_realtime', 'OpenAI Realtime'],
  ]);
  assert.deepEqual(labels(schema.developer.dict.wakePolicy), [
    ['speech', '语音'], ['speech_and_vision', '语音和视频'], ['none', '关闭'],
  ]);
  assert.equal(schema.conversation.dict.voiceName.meta.hidden, true);
  assert.equal(schema.conversation.dict.scenarioPreset.meta.description, '接话策略');
});

test('user settings exclude technical MOSS controls and defaults follow the selected protocol', () => {
  const config = runtimeConfig(Config({ enabled: true }));
  assert.deepEqual(Object.keys(config.conversation).sort(), [
    'instructions', 'memoryScope', 'replyLanguage', 'scenarioDescription', 'scenarioPreset', 'userId', 'voiceName',
  ]);
  assert.equal(mossOptions(config).endpoint, MOSS_ENDPOINT);
  assert.equal(mossOptions(config).model, MOSS_MODEL);
  config.developer.protocol = 'openai_realtime';
  assert.equal(openAIOptions(config).endpoint, OPENAI_ENDPOINT);
  assert.equal(openAIOptions(config).model, OPENAI_MODEL);
  assert.equal(openAIOptions(config).eagerness, 'auto');
});

test('OpenAI instructions contain persona and language without MOSS-only wire fields', () => {
  const config = runtimeConfig(Config({
    persona: { name: '小莫', aliases: '莫莫, 助手', prompt: '温和、冷静' },
    conversation: { instructions: '回答简洁', scenarioDescription: '口语陪练', replyLanguage: 'en', scenarioPreset: 'eager' },
  }));
  const text = openAIInstructions(config);
  assert.match(text, /小莫/);
  assert.match(text, /口语陪练/);
  assert.match(text, /英语/);
  assert.equal(text.includes('idle_timeout'), false);
  assert.equal(openAIOptions(config).eagerness, 'high');
});
