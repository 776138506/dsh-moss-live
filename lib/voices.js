import { randomBytes } from 'node:crypto';
import { credentialRef } from '@deepseek-ai/dsh-credentials';
import { runtimeConfig } from './config.js';

export const OPENAI_VOICES = Object.freeze([
  'alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse', 'marin', 'cedar',
].map(id => Object.freeze({
  id, name: id[0].toUpperCase() + id.slice(1), recommended: id === 'marin' || id === 'cedar',
})));

export class VoiceError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'VoiceError';
    this.code = code;
    this.status = status;
  }
}

const protocols = new Set(['moss_live', 'openai_realtime']);
const voiceId = value => {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 200 || /[\r\n\0]/.test(value)) {
    throw new VoiceError('invalid-voice', '音色 ID 无效');
  }
  return value.trim();
};

function apiRoot(config) {
  let url;
  try { url = new URL(config.developer.protocol === 'openai_realtime'
    ? config.developer.endpoint || 'wss://api.openai.com/v1/realtime'
    : config.developer.endpoint || 'wss://api.mosi.cn/v1/realtime'); } catch {
    throw new VoiceError('invalid-endpoint', 'Realtime WSS 地址无效');
  }
  if (url.protocol !== 'wss:' || !url.hostname) throw new VoiceError('invalid-endpoint', '音色服务只接受 WSS 加密地址');
  url.protocol = 'https:';
  return url.origin;
}

/** Host-only voice catalogue and speech previews. No response contains credentials. */
export class VoiceService {
  constructor(ctx, config, fetcher = globalThis.fetch) {
    this.ctx = ctx;
    this.config = config;
    this.fetcher = fetcher;
    this.previews = new Map();
  }

  configuration(protocol, endpoint) {
    const config = runtimeConfig(this.config);
    if (protocol !== undefined) {
      if (!protocols.has(protocol)) throw new VoiceError('invalid-protocol', '实时协议无效');
      if (config.developer.protocol !== protocol && endpoint === undefined) {
        config.developer.endpoint = '';
        config.developer.model = '';
      }
      config.developer.protocol = protocol;
    }
    if (endpoint !== undefined) {
      if (typeof endpoint !== 'string' || endpoint.length > 2048) throw new VoiceError('invalid-endpoint', 'Realtime WSS 地址无效');
      config.developer.endpoint = endpoint;
    }
    if (!protocols.has(config.developer.protocol)) config.developer.protocol = 'moss_live';
    return config;
  }

  async key(config) {
    const resolved = await this.ctx.credentials.resolve(credentialRef(config.credentialRef));
    const key = resolved?.value?.trim();
    if (!key) throw new VoiceError('missing-key', '请先在插件设置中配置 API Key', 409);
    return key;
  }

  async list(protocol, endpoint) {
    const config = this.configuration(protocol, endpoint);
    if (config.developer.protocol === 'openai_realtime') {
      return { voices: OPENAI_VOICES.map(voice => ({ ...voice })), custom: true };
    }
    let response;
    try {
      response = await this.fetcher(`${apiRoot(config)}/v1/audio/voices?limit=20`, {
        headers: { Authorization: `Bearer ${await this.key(config)}` }, signal: AbortSignal.timeout(15000),
      });
    } catch (error) {
      if (error instanceof VoiceError) throw error;
      throw new VoiceError('upstream', '无法连接音色服务', 502);
    }
    if (!response.ok) throw new VoiceError(response.status === 401 || response.status === 403 ? 'unauthorized' : 'upstream',
      response.status === 401 || response.status === 403 ? 'API Key 未被服务接受' : '音色列表读取失败', 502);
    let body;
    try { body = await response.json(); } catch { throw new VoiceError('upstream', '音色列表响应无效', 502); }
    if (!Array.isArray(body?.data)) throw new VoiceError('upstream', '音色列表响应无效', 502);
    return {
      voices: body.data.filter(item => typeof item?.id === 'string' && item.id && item.id.length <= 200)
        .map(item => ({ id: item.id, name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : item.id })),
      custom: true,
    };
  }

  beginPreview(id, protocol, endpoint) {
    const config = this.configuration(protocol, endpoint);
    const key = randomBytes(18).toString('base64url');
    this.previews.set(key, { id: voiceId(id), config, expires: Date.now() + 5 * 60_000 });
    for (const [stored, value] of this.previews) if (value.expires < Date.now()) this.previews.delete(stored);
    return key;
  }

  media(key, options = {}) {
    const preview = this.previews.get(key);
    if (!preview || preview.expires < Date.now()) {
      this.previews.delete(key);
      throw new VoiceError('preview-expired', '试听已过期，请重新点击音色', 404);
    }
    return this.synthesize(preview.id, preview.config, options.signal);
  }

  async preview(id, protocol, endpoint, signal) {
    return this.synthesize(voiceId(id), this.configuration(protocol, endpoint), signal);
  }

  async synthesize(id, config, signal) {
    const openai = config.developer.protocol === 'openai_realtime';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    try {
      const response = await this.fetcher(`${apiRoot(config)}/v1/audio/speech`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${await this.key(config)}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(openai ? {
          model: 'gpt-4o-mini-tts', voice: id, input: '你好，很高兴和你说话。', response_format: 'mp3',
        } : {
          model: 'moss-tts-1.5-flash', voice_id: id, input: '你好，很高兴和你说话。',
          response_format: 'mp3', delivery_method: 'audio',
        }),
        signal: controller.signal,
      });
      if (!response.ok) throw new VoiceError(response.status === 401 || response.status === 403 ? 'unauthorized' : 'upstream',
        response.status === 401 || response.status === 403 ? 'API Key 未被服务接受' : '该音色暂时无法试听', 502);
      const body = Buffer.from(await response.arrayBuffer());
      if (!body.length || body.length > 16 * 1024 * 1024) throw new VoiceError('upstream', '试听音频大小无效', 502);
      return { body, contentType: 'audio/mpeg' };
    } catch (error) {
      if (error instanceof VoiceError) throw error;
      throw new VoiceError('upstream', '试听音频生成失败', 502);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }
}

export function publicVoiceError(error) {
  if (error instanceof VoiceError) return error;
  return new VoiceError('voice-failed', '音色操作失败', 500);
}
