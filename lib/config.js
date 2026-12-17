import z from '@deepseek-ai/schemastery';

export const CREDENTIAL_REF = 'DSH_MOSS_LIVE_API_KEY';
export const MOSS_ENDPOINT = 'wss://api.mosi.cn/v1/realtime';
export const MOSS_MODEL = 'moss-live-1.1';
export const OPENAI_ENDPOINT = 'wss://api.openai.com/v1/realtime';
export const OPENAI_MODEL = 'gpt-realtime-2.1';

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

export const Config = z.object({
  enabled: z.boolean().default(false).volatile()
    .description('启用插件提供的实时通话（手机使用原电话按钮，桌面使用实时语音面板）'),
  credentials: z.object({
    credentialRef: z.const(CREDENTIAL_REF).default(CREDENTIAL_REF).role('credential-ref'),
    apiKey: SecretSentinel.description('API Key：仅写入主机凭据库，不会发送到 App 或浏览器'),
  }).volatile().description('模型凭据'),
  persona: z.object({
    name: z.string().max(200).default('').description('助手名称'),
    aliases: z.string().max(500).default('').description('助手别名（用英文逗号分隔）'),
    prompt: z.string().max(8000).role('textarea').default('').description('人设与身份描述'),
  }).volatile().description('人设'),
  conversation: z.object({
    instructions: z.string().max(16000).role('textarea').default('')
      .description('回答规则与风格；情绪、语气等自然语言要求写在这里'),
    scenarioPreset: z.union([
      choice('normal', '默认'), choice('eager', '积极'), choice('cautious', '谨慎'),
    ]).default('normal').description('接话策略'),
    scenarioDescription: z.string().max(4000).role('textarea').default('')
      .description('场景描述（填写后优先于预设）'),
    replyLanguage: Language.default('auto').description('回复语言'),
    voiceName: z.string().max(200).default('').hidden(),
    memoryScope: z.union([
      choice('session', '本次会话'), choice('user', '同一终端用户'),
    ]).default('session').description('记忆范围'),
    userId: z.string().max(200).default('')
      .description('稳定终端用户 ID；记忆范围选择“同一终端用户”时必填'),
  }).volatile().description('对话与声音'),
  developer: z.object({
    protocol: z.union([
      choice('moss_live', 'MOSS Live'), choice('openai_realtime', 'OpenAI Realtime'),
    ]).default('moss_live').description('实时协议'),
    endpoint: z.string().max(2048).default('')
      .description('Realtime WSS 地址（留空使用协议默认地址）'),
    model: z.string().max(200).default('').description('模型 ID（留空使用协议默认模型）'),
    speed: z.number().min(0.5).max(1.5).step(0.05).default(1).role('slider')
      .description('MOSS 语速'),
    volumeDb: z.number().min(-20).max(16).step(1).default(0).role('slider')
      .description('MOSS 输出音量（dB）'),
    idleTimeoutS: z.number().min(0).max(60).step(1).default(0)
      .description('MOSS 待机秒数（0 关闭）'),
    wakePolicy: z.union([
      choice('speech', '语音'), choice('speech_and_vision', '语音和视频'), choice('none', '关闭'),
    ]).default('speech').description('MOSS 待机唤醒策略'),
    delegation: z.union([
      choice('none', '关闭'), choice('server', 'MOSS 平台沙箱'),
    ]).default('none').description('MOSS 后台委派'),
    outputRate: z.union([z.const(16000), z.const(24000), z.const(48000)]).default(48000)
      .description('MOSS PCM16 输出采样率'),
    deliveryLeadMs: z.number().min(0).max(10000).step(100).default(0)
      .description('MOSS 服务端音频提前发送时长（毫秒）'),
  }).volatile().collapse().description('开发者设置'),
}).description('实时语音插件');

const value = ref => typeof ref?.get === 'function' ? ref.get() : ref;

export function runtimeConfig(config) {
  const root = value(config) ?? {};
  const persona = value(root.persona) ?? {};
  const conversation = value(root.conversation) ?? {};
  const developer = value(root.developer) ?? {};
  const credentials = value(root.credentials) ?? {};
  return {
    enabled: value(root.enabled) === true,
    credentialRef: value(credentials.credentialRef) || CREDENTIAL_REF,
    persona: {
      name: value(persona.name) || '', aliases: value(persona.aliases) || '', prompt: value(persona.prompt) || '',
    },
    conversation: Object.fromEntries([
      'instructions', 'scenarioPreset', 'scenarioDescription', 'replyLanguage', 'voiceName', 'memoryScope', 'userId',
    ].map(key => [key, value(conversation[key])])),
    developer: Object.fromEntries(
      ['protocol', 'endpoint', 'model', 'speed', 'volumeDb', 'idleTimeoutS', 'wakePolicy', 'delegation', 'outputRate', 'deliveryLeadMs']
        .map(key => [key, value(developer[key])]),
    ),
  };
}

export function mossOptions(config) {
  const c = config.conversation;
  const d = config.developer;
  return {
    endpoint: d.endpoint || MOSS_ENDPOINT,
    model: d.model || MOSS_MODEL,
    outputRate: d.outputRate || 48000,
    memoryScope: c.memoryScope || 'session',
    userId: c.userId || '',
    delegation: d.delegation || 'none',
    voiceName: c.voiceName || '',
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

const languageNames = {
  zh: '中文', en: '英语', ja: '日语', ko: '韩语', de: '德语', fr: '法语', es: '西班牙语',
  ru: '俄语', it: '意大利语', pt: '葡萄牙语', tr: '土耳其语', el: '希腊语', id: '印度尼西亚语', ms: '马来语',
};

export function openAIInstructions(config) {
  const p = config.persona;
  const c = config.conversation;
  const aliases = (p.aliases || '').split(',').map(item => item.trim()).filter(Boolean);
  const parts = [];
  if (p.name?.trim()) parts.push(`助手名称：${p.name.trim()}`);
  if (aliases.length) parts.push(`助手别名：${aliases.join('、')}`);
  if (p.prompt?.trim()) parts.push(p.prompt.trim());
  if (c.scenarioDescription?.trim()) parts.push(`场景：${c.scenarioDescription.trim()}`);
  if (c.instructions?.trim()) parts.push(c.instructions.trim());
  if (languageNames[c.replyLanguage]) parts.push(`请使用${languageNames[c.replyLanguage]}回复。`);
  return parts.join('\n\n');
}

export function openAIOptions(config) {
  const c = config.conversation;
  const d = config.developer;
  return {
    endpoint: d.endpoint || OPENAI_ENDPOINT,
    model: d.model || OPENAI_MODEL,
    voiceName: c.voiceName || '',
    eagerness: { normal: 'auto', eager: 'high', cautious: 'low' }[c.scenarioPreset || 'normal'],
    instructions: openAIInstructions(config),
  };
}
