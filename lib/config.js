import z from '@deepseek-ai/schemastery';

export const CREDENTIAL_REF = 'DSH_MOSS_LIVE_API_KEY';

const SecretSentinel = z.transform(z.any(), value => {
  if (value !== '') throw new Error('密钥只能通过凭据服务写入。');
  return '';
}, true).default('').role('secret');

const Language = z.union([
  'auto', 'zh', 'en', 'ja', 'ko', 'de', 'fr', 'es', 'ru', 'it', 'pt', 'tr', 'el', 'id', 'ms',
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
    scenarioPreset: z.union(['normal', 'eager', 'cautious']).default('normal')
      .description('接话策略：默认 / 积极 / 谨慎'),
    scenarioDescription: z.string().max(4000).role('textarea').default('')
      .description('场景描述（填写后优先于预设）'),
    replyLanguage: Language.default('auto').description('回复语言'),
    voiceName: z.string().max(200).default('')
      .description('音色 ID（取官方音色列表的 data[].id；留空使用服务默认音色）'),
    speed: z.number().min(0.5).max(1.5).step(0.05).default(1).role('slider')
      .description('语速（服务不支持时会明确返回错误）'),
    volumeDb: z.number().min(-20).max(16).step(1).default(0).role('slider')
      .description('输出音量（dB）'),
    idleTimeoutS: z.number().min(0).max(60).step(1).default(0)
      .description('无交互进入待机的秒数；0 关闭'),
    wakePolicy: z.union(['speech', 'speech_and_vision', 'none']).default('speech')
      .description('待机唤醒策略'),
    memoryScope: z.union(['session', 'user']).default('session')
      .description('记忆范围：本次会话 / 同一终端用户'),
    userId: z.string().max(200).default('')
      .description('稳定终端用户 ID；记忆范围选择 user 时必填'),
    delegation: z.union(['none', 'server']).default('none')
      .description('后台委派：关闭 / MOSS 平台沙箱'),
  }).volatile().description('对话与声音'),
  developer: z.object({
    protocol: z.const('moss_live').default('moss_live')
      .description('线协议；其他协议需安装对应适配器，不是仅替换地址'),
    endpoint: z.string().max(2048).default('wss://api.mosi.cn/v1/realtime')
      .description('MOSS Live 或协议兼容服务的 WSS 地址'),
    model: z.string().max(200).default('moss-live-1.1').description('模型 ID'),
    outputRate: z.union([z.const(16000), z.const(24000), z.const(48000)]).default(48000)
      .description('PCM16 输出采样率'),
    deliveryLeadMs: z.number().min(0).max(10000).step(100).default(0)
      .description('服务端音频提前发送时长（毫秒）；0 使用服务默认值'),
  }).volatile().collapse().description('开发者设置（普通用户无需修改）'),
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
      'instructions', 'scenarioPreset', 'scenarioDescription', 'replyLanguage', 'voiceName', 'speed', 'volumeDb',
      'idleTimeoutS', 'wakePolicy', 'memoryScope', 'userId', 'delegation',
    ].map(key => [key, value(conversation[key])])),
    developer: Object.fromEntries(
      ['protocol', 'endpoint', 'model', 'outputRate', 'deliveryLeadMs'].map(key => [key, value(developer[key])]),
    ),
  };
}

export function mossOptions(config) {
  const c = config.conversation;
  const d = config.developer;
  return {
    endpoint: d.endpoint,
    model: d.model,
    outputRate: d.outputRate,
    memoryScope: c.memoryScope,
    userId: c.userId,
    delegation: c.delegation,
    voiceName: c.voiceName,
    output: {
      speed: c.speed,
      volumeDb: c.volumeDb,
      ...(d.deliveryLeadMs > 0 ? { deliveryLeadMs: d.deliveryLeadMs } : {}),
    },
    session: buildSessionUpdate(config),
  };
}

export function buildSessionUpdate(config) {
  const p = config.persona;
  const c = config.conversation;
  const aliases = p.aliases.split(',').map(item => item.trim()).filter(Boolean);
  const session = {
    instructions: c.instructions,
    scenario: {
      preset: c.scenarioPreset,
      ...(c.scenarioDescription.trim() ? { description: c.scenarioDescription.trim() } : {}),
    },
    reply_language: c.replyLanguage,
    idle_timeout_s: c.idleTimeoutS,
    wake_policy: { type: c.wakePolicy },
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
