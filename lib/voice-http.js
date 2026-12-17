import { publicVoiceError, VoiceError } from './voices.js';

export const DESKTOP_VOICES_PATH = '/dsh-realtime-assistant/v1/voices';
export const DESKTOP_VOICE_PREVIEW_PATH = '/dsh-realtime-assistant/v1/voice-preview';

const send = (res, status, body, contentType = 'application/json; charset=utf-8') => {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(contentType.startsWith('application/json') ? JSON.stringify(body) : body);
  res.writeHead(status, {
    'Content-Type': contentType, 'Content-Length': bytes.length, 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(bytes);
};

async function bodyOf(req) {
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (Buffer.byteLength(text) > 4096) throw new VoiceError('too-large', '请求过大', 413);
  }
  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body;
  } catch { throw new VoiceError('invalid-request', '请求格式无效'); }
}

export function registerVoiceRoutes(ctx, voices) {
  const owner = (req, res, peer) => {
    if (peer?.principal?.kind === 'owner') return true;
    send(res, 403, { error: { code: 'forbidden', message: 'Owner access required' } });
    return false;
  };
  const removeList = ctx.webServer.register({
    kind: 'exact', path: DESKTOP_VOICES_PATH, auth: 'required',
    async handler(req, res, peer) {
      if (!owner(req, res, peer)) return;
      try {
        if (req.method !== 'GET') throw new VoiceError('method-not-allowed', '请求方法不支持', 405);
        const query = new URL(req.url, 'https://localhost').searchParams;
        const protocol = query.get('protocol') || undefined;
        const endpoint = query.has('endpoint') ? query.get('endpoint') : undefined;
        send(res, 200, await voices.list(protocol, endpoint));
      } catch (error) {
        const safe = publicVoiceError(error);
        send(res, safe.status, { error: { code: safe.code, message: safe.message } });
      }
    },
  });
  const removePreview = ctx.webServer.register({
    kind: 'exact', path: DESKTOP_VOICE_PREVIEW_PATH, auth: 'required',
    async handler(req, res, peer) {
      if (!owner(req, res, peer)) return;
      try {
        if (req.method !== 'POST') throw new VoiceError('method-not-allowed', '请求方法不支持', 405);
        const body = await bodyOf(req);
        const clip = await voices.preview(body.id, body.protocol, body.endpoint, req.signal);
        send(res, 200, clip.body, clip.contentType);
      } catch (error) {
        const safe = publicVoiceError(error);
        send(res, safe.status, { error: { code: safe.code, message: safe.message } });
      }
    },
  });
  return () => { removeList(); removePreview(); };
}
