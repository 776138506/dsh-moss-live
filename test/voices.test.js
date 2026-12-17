import assert from 'node:assert/strict';
import test from 'node:test';
import { Config } from '../lib/config.js';
import { OPENAI_VOICES, VoiceService } from '../lib/voices.js';

const response = (body, ok = true, status = 200) => ({
  ok, status,
  json: async () => body,
  arrayBuffer: async () => Uint8Array.from(Buffer.from(body)).buffer,
});

function fixture(input = {}, fetcher = async () => { throw new Error('unexpected fetch'); }) {
  const ctx = { credentials: { resolve: async () => ({ value: 'test-only-secret' }) } };
  return { ctx, config: Config(input), service: new VoiceService(ctx, Config(input), fetcher) };
}

test('OpenAI built-in voices need no network and expose custom voice support', async () => {
  const { service } = fixture({ developer: { protocol: 'openai_realtime' } });
  const result = await service.list('openai_realtime');
  assert.equal(result.voices.length, OPENAI_VOICES.length);
  assert.equal(result.custom, true);
  assert.ok(result.voices.find(voice => voice.id === 'marin')?.recommended);
});

test('MOSS catalogue and preview stay on the Host and derive HTTPS from WSS', async () => {
  const requests = [];
  const fetcher = async (url, options) => {
    requests.push({ url, options });
    return requests.length === 1 ? response({ data: [{ id: 'voice-a', name: '小莫' }] }) : response('mp3-bytes');
  };
  const { service } = fixture({ developer: { endpoint: 'wss://example.test/v1/realtime' } }, fetcher);
  const list = await service.list();
  assert.deepEqual(list, { voices: [{ id: 'voice-a', name: '小莫' }], custom: true });
  const key = service.beginPreview('voice-a');
  assert.match(key, /^[A-Za-z0-9_-]{1,128}$/);
  const clip = await service.media(key);
  assert.equal(clip.contentType, 'audio/mpeg');
  assert.equal(clip.body.toString(), 'mp3-bytes');
  assert.equal(requests[0].url, 'https://example.test/v1/audio/voices?limit=20');
  assert.equal(requests[1].options.headers.Authorization, 'Bearer test-only-secret');
  assert.deepEqual(JSON.parse(requests[1].options.body), {
    model: 'moss-tts-1.5-flash', voice_id: 'voice-a', input: '你好，很高兴和你说话。',
    response_format: 'mp3', delivery_method: 'audio',
  });
  assert.equal(JSON.stringify(list).includes('test-only-secret'), false);
});

test('OpenAI preview follows the current settings draft and uses the OpenAI speech contract', async () => {
  let request;
  const { service } = fixture({}, async (url, options) => {
    request = { url, options };
    return response('openai-mp3');
  });
  await service.preview('marin', 'openai_realtime', 'wss://openai-compatible.test/v1/realtime');
  assert.equal(request.url, 'https://openai-compatible.test/v1/audio/speech');
  assert.deepEqual(JSON.parse(request.options.body), {
    model: 'gpt-4o-mini-tts', voice: 'marin', input: '你好，很高兴和你说话。', response_format: 'mp3',
  });
});

test('voice service rejects plaintext endpoints before sending credentials', async () => {
  let called = false;
  const { service } = fixture({}, async () => { called = true; });
  await assert.rejects(service.preview('voice', 'moss_live', 'http://example.test'), error => error.code === 'invalid-endpoint');
  assert.equal(called, false);
  assert.throws(() => service.media('unknown'), error => error.code === 'preview-expired');
});
