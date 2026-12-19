import z from '@deepseek-ai/schemastery';

export const CREDENTIAL_REF = 'DSH_MOSS_LIVE_API_KEY';
export const MOSS_ENDPOINT = 'wss://api.mosi.cn/v1/realtime';
export const MOSS_MODEL = 'moss-live-1.1';

// Public entries whose change_voice handshake passed against MOSS Live on 2026-12-18.
// Other public-library voices require reference-audio changes and are not realtime choices yet.
export const MOSS_VOICES = Object.freeze([
  ['8ac41d85-3ba0-4e79-ba6e-a19edf06b226', '旁白・笃行'],
  ['fbd70f03-779c-478d-b20d-4da2541c3da1', '英伦低音长官'],
  ['8d85572c-a662-4d4b-b73f-9c5e7332bfc0', '正气女警官'],
].map(([id, name]) => Object.freeze({ id, name })));

const SecretSentinel = z.transform(z.any(), value => {
  if (value !== '') throw new Error('密钥只能通过凭据服务写入。');
  return '';
}, true).default('').role('secret');

const choice = (value, label) => z.const(value).description(label);
const Language = z.union([
  choice('auto', '自动'), choice('zh', '中文'), choice('en', '英语'), choice('ja', '日语'),
  choice('ko', '韩语'), choice('de', '德语'), choice('fr', '法语'), choice('es', '西班牙语'),
  choice('ru', '俄语'), choice('it', '意大利语'), choice('pt', '葡萄牙语'), choice('tr', '土耳其语'),
  choice('el', '希腊语'), choice('id', '印度尼西亚语'), choice('ms', '马来语'),
]);
const MossVoice = z.union([
  choice('', '服务默认'),
  ...MOSS_VOICES.map(voice => choice(voice.id, voice.name)),
]);

export const Config = z.object({
  enabled: z.boolean().default(false).volatile().description('启用实时通话'),
  credentials: z.object({
    credentialRef: z.const(CREDENTIAL_REF).default(CREDENTIAL_REF).role('credential-ref'),
    apiKey: SecretSentinel.description('API Key'),
  }).volatile().description('模型凭据'),
  persona: z.object({
    name: z.string().max(200).default('').description('助手名称'),
    aliases: z.string().max(500).default('').description('助手别名'),
    prompt: z.string().max(8000).role('textarea').default('').description('人设与身份描述'),
  }).volatile().description('人设'),
  conversation: z.object({
    instructions: z.string().max(16000).role('textarea').default('').description('回答规则'),
    scenarioPreset: z.union([
      choice('cautious', '谨慎'), choice('normal', '默认'), choice('eager', '积极'),
    ]).default('normal').description('接话策略'),
    scenarioDescription: z.string().max(4000).role('textarea').default('').description('场景描述'),
    replyLanguage: Language.default('auto').description('回复语言'),
    // Upgrade compatibility only. None of these legacy fields is user-visible.
    voiceName: z.string().max(200).default('').hidden(),
    mossVoiceName: z.string().max(200).hidden(),
    openaiVoiceName: z.string().max(200).hidden(),
    memoryScope: z.union([
      choice('session', '本次会话'), choice('user', '同一终端用户'),
    ]).default('session').hidden(),
    userId: z.string().max(200).hidden(),
  }).volatile().description('对话'),
  voice: z.object({
    mossVoiceName: MossVoice.default('').description('MOSS 音色'),
  }).volatile().description('音色'),
  developer: z.object({
    mossEndpoint: z.string().max(2048).default('').description('MOSS WSS'),
    mossModel: z.string().max(200).default('').description('MOSS 模型'),
    memoryScope: z.union([
      choice('session', '本次会话'), choice('user', '同一终端用户'),
    ]).default('session').description('记忆范围'),
    userId: z.string().max(200).hidden(),
    speed: z.number().min(0.5).max(1.5).step(0.05).default(1).role('slider').description('语速'),
    volumeDb: z.number().min(-20).max(16).step(1).default(0).role('slider').description('输出音量（dB）'),
    idleTimeoutS: z.number().min(0).max(60).step(1).default(0).description('待机秒数'),
    wakePolicy: z.union([
      choice('speech', '语音'), choice('speech_and_vision', '语音和视频'), choice('none', '关闭'),
    ]).default('speech').description('待机唤醒策略'),
    delegation: z.union([
      choice('none', '关闭'), choice('client', '本地 DSH Go'), choice('server', 'MOSS 平台沙箱'),
    ]).default('client').description('后台委派'),
    outputRate: z.union([z.const(16000), z.const(24000), z.const(48000)]).default(48000)
      .description('PCM16 输出采样率'),
    deliveryLeadMs: z.number().min(0).max(10000).step(100).default(0).description('音频提前发送（毫秒）'),
    // Hidden 0.2.x fields keep existing installations readable without restoring protocol switching.
    protocol: z.string().hidden(),
    endpoint: z.string().max(2048).hidden(),
    model: z.string().max(200).hidden(),
    openaiEndpoint: z.string().max(2048).hidden(),
    openaiModel: z.string().max(200).hidden(),
  }).volatile().collapse().description('开发者设置'),
}).description('实时语音插件');

const value = ref => typeof ref?.get === 'function' ? ref.get() : ref;

export function runtimeConfig(config) {
  const root = value(config) ?? {};
  const persona = value(root.persona) ?? {};
  const conversation = value(root.conversation) ?? {};
  const voice = value(root.voice) ?? {};
  const developer = value(root.developer) ?? {};
  const credentials = value(root.credentials) ?? {};
  const storedVoice = value(voice.mossVoiceName);
  const legacyVoice = value(conversation.mossVoiceName);
  const storedEndpoint = value(developer.mossEndpoint);
  const storedModel = value(developer.mossModel);
  return {
    enabled: value(root.enabled) === true,
    credentialRef: value(credentials.credentialRef) || CREDENTIAL_REF,
    persona: {
      name: value(persona.name) || '', aliases: value(persona.aliases) || '', prompt: value(persona.prompt) || '',
    },
    conversation: {
      ...Object.fromEntries([
        'instructions', 'scenarioPreset', 'scenarioDescription', 'replyLanguage',
      ].map(key => [key, value(conversation[key])])),
      voiceName: storedVoice ?? legacyVoice ?? value(conversation.voiceName) ?? '',
    },
    developer: {
      ...Object.fromEntries(
        ['mossEndpoint', 'mossModel', 'memoryScope', 'userId', 'speed', 'volumeDb', 'idleTimeoutS', 'wakePolicy', 'delegation', 'outputRate', 'deliveryLeadMs']
          .map(key => [key, value(developer[key])]),
      ),
      memoryScope: value(developer.memoryScope) ?? value(conversation.memoryScope) ?? 'session',
      userId: value(developer.userId) ?? value(conversation.userId) ?? '',
      endpoint: storedEndpoint ?? value(developer.endpoint) ?? '',
      model: storedModel ?? value(developer.model) ?? '',
    },
  };
}

export function mossOptions(config) {
  const c = config.conversation;
  const d = config.developer;
  return {
    endpoint: d.endpoint || MOSS_ENDPOINT,
    model: d.model || MOSS_MODEL,
    outputRate: d.outputRate || 48000,
    memoryScope: d.memoryScope || 'session',
    userId: d.userId ?? '',
    delegation: d.delegation || 'client',
    voiceName: MOSS_VOICES.some(voice => voice.id === c.voiceName) ? c.voiceName : '',
    output: {
      speed: d.speed ?? 1,
      volumeDb: d.volumeDb ?? 0,
      ...(d.deliveryLeadMs > 0 ? { deliveryLeadMs: d.deliveryLeadMs } : {}),
    },
    session: buildSessionUpdate(config),
  };
}

export function buildSessionUpdate(config) {
  const p = config.persona;
  const c = config.conversation;
  const d = config.developer;
  const aliases = p.aliases.split(',').map(item => item.trim()).filter(Boolean);
  const session = {
    instructions: c.instructions || '',
    scenario: {
      preset: c.scenarioPreset || 'normal',
      ...(c.scenarioDescription?.trim() ? { description: c.scenarioDescription.trim() } : {}),
    },
    reply_language: c.replyLanguage || 'auto',
    idle_timeout_s: d.idleTimeoutS ?? 0,
    wake_policy: { type: d.wakePolicy || 'speech' },
  };
  if (p.name.trim() || p.prompt.trim() || aliases.length) {
    session.persona = {
      ...(p.name.trim() ? { name: p.name.trim() } : {}),
      ...(aliases.length ? { aliases } : {}),
      ...(p.prompt.trim() ? { prompt: p.prompt.trim() } : {}),
    };
  }
  return session;
}
