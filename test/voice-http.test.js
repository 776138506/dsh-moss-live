import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { registerVoiceRoutes } from '../lib/voice-http.js';

const owner = { principal: { kind: 'owner' } };
const request = (method, url, body) => Object.assign(Readable.from(body === undefined ? [] : [JSON.stringify(body)]), { method, url });
const response = () => ({
  writeHead(status, headers) { this.status = status; this.headers = headers; },
  end(body) { this.body = body || Buffer.alloc(0); },
});

test('desktop voice routes are owner-only and follow protocol and endpoint drafts', async () => {
  const routes = new Map();
  const calls = [];
  const ctx = { webServer: { register(route) { routes.set(route.path, route); return () => {}; } } };
  registerVoiceRoutes(ctx, {
    async list(protocol, endpoint) { calls.push(['list', protocol, endpoint]); return { voices: [] }; },
    async preview(id, protocol, endpoint) {
      calls.push(['preview', id, protocol, endpoint]);
      return { body: Buffer.from('mp3'), contentType: 'audio/mpeg' };
    },
  });
  const list = routes.get('/dsh-realtime-assistant/v1/voices');
  const denied = response();
  await list.handler(request('GET', '/'), denied, { principal: { kind: 'guest' } });
  assert.equal(denied.status, 403);
  const listed = response();
  await list.handler(request('GET', '/?protocol=openai_realtime&endpoint=wss%3A%2F%2Fexample.test%2Fv1%2Frealtime'), listed, owner);
  assert.equal(listed.status, 200);
  assert.deepEqual(calls[0], ['list', 'openai_realtime', 'wss://example.test/v1/realtime']);
  const preview = routes.get('/dsh-realtime-assistant/v1/voice-preview');
  const played = response();
  await preview.handler(request('POST', '/', { id: 'marin', protocol: 'openai_realtime', endpoint: '' }), played, owner);
  assert.equal(played.status, 200);
  assert.equal(played.body.toString(), 'mp3');
  assert.deepEqual(calls[1], ['preview', 'marin', 'openai_realtime', '']);
});
