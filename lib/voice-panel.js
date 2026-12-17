import { runtimeConfig } from './config.js';
import { publicVoiceError, VoiceError } from './voices.js';

const NAME = 'dsh-realtime-assistant';
const text = (en, zh, english) => en ? english : zh;
const currentText = (en, active) => text(en, `当前音色：${active || '服务默认'}`, `Current voice: ${active || 'Service default'}`);

async function saveVoice(ctx, value) {
  const editor = ctx.get('configEditor');
  const entries = [...(editor?.entries?.() || [])].filter(entry => entry.options?.name === NAME);
  if (entries.length !== 1 || editor.canWrite(entries[0]) !== true) {
    throw new VoiceError('config-readonly', '当前 Host 不允许写入插件配置', 409);
  }
  await editor.edit(entries[0], current => ({
    ...current,
    conversation: { ...current?.conversation, voiceName: value },
  }));
}

export function registerVoicePanel(ctx, config, voices) {
  let selected;
  const preview = (id, name) => {
    selected = { id, name };
    const key = voices.beginPreview(id);
    return [
      { type: 'audio', op: 'play', instance: 'voice-preview', src: 'media:voice-preview', key },
      { type: 'patch', data: { selectedName: name || id } },
    ];
  };
  ctx.dshGo.panel('voices', {
    view: (_scope, caps = {}) => {
      const en = caps.locale?.startsWith('en') === true;
      const gallery = caps.components?.includes('gallery') === true;
      const form = caps.components?.includes('form') === true;
      const children = [
        { type: 'text', text: { $: 'data.currentText' } },
        { type: 'text', text: { $: 'data.selectedName' }, tone: 'muted' },
        gallery ? {
          type: 'gallery', columns: 3, aspect: 1, items: { $: 'data.voiceCards' },
        } : {
          type: 'list', items: { $: 'data.voiceItems' },
        },
        { type: 'actions', items: [
          { label: text(en, '使用此音色', 'Use this voice'), icon: 'check', action: 'use' },
          { label: text(en, '恢复默认', 'Use default'), icon: 'refresh', action: 'default' },
        ] },
      ];
      if (form) children.push({
        type: 'form', label: text(en, '自定义音色', 'Custom voice'), submit: 'custom',
        submitLabel: text(en, '试听自定义音色', 'Preview custom voice'),
        children: [{ type: 'textField', label: text(en, '音色 ID', 'Voice ID'), bind: 'data.customVoice',
          placeholder: 'voice_1234', required: true, maxLength: 200 }],
      });
      return {
        v: form ? 2 : 1, type: 'stack', title: text(en, '音色', 'Voices'),
        ...(form ? { style: { gap: 'L' } } : {}), children,
      };
    },
    data: async (_scope, emit, caps) => {
      const en = caps?.locale?.startsWith('en') === true;
      const active = runtimeConfig(config).conversation.voiceName || '';
      const base = {
        currentText: currentText(en, active),
        selectedName: text(en, '点击音色试听，再确认使用', 'Tap a voice to preview, then confirm'),
        customVoice: '', voiceCards: [], voiceItems: [],
      };
      emit(base);
      try {
        const result = await voices.list();
        emit({
          ...base,
          voiceCards: result.voices.map((voice, index) => ({
            src: `asset:avatars/voice-${index % 10}.png`, alt: voice.name,
            caption: `${voice.name}${voice.id === active ? ' ✓' : ''}`,
            action: { id: 'preview', args: { id: voice.id, name: voice.name } },
          })),
          voiceItems: result.voices.map(voice => ({
            title: voice.name, subtitle: voice.id === active ? text(en, '使用中', 'In use') : text(en, '点击试听', 'Tap to preview'),
            trailing: voice.id === active ? '✓' : '', icon: 'speaker',
            action: { id: 'preview', args: { id: voice.id, name: voice.name } },
          })),
        });
      } catch (error) {
        emit({ ...base, selectedName: publicVoiceError(error).message });
      }
    },
    actions: {
      preview: (_scope, event) => preview(event.value?.id, event.value?.name),
      custom: (_scope, event) => {
        const id = event.value?.values?.['data.customVoice'];
        return preview(id, id);
      },
      use: async (_scope, event) => {
        if (!selected) throw new VoiceError('voice-not-selected', '请先点击音色试听');
        await saveVoice(ctx, selected.id);
        const en = event.locale?.startsWith('en') === true;
        return [{ type: 'patch', data: {
          currentText: currentText(en, selected.id), selectedName: text(en, `已使用：${selected.name}`, `Using: ${selected.name}`),
        } }, { type: 'toast', text: text(en, '已使用此音色', 'Voice saved') }];
      },
      default: async (_scope, event) => {
        await saveVoice(ctx, '');
        selected = undefined;
        const en = event.locale?.startsWith('en') === true;
        return [{ type: 'patch', data: {
          currentText: currentText(en, ''), selectedName: text(en, '已恢复服务默认音色', 'Service default restored'),
        } }, { type: 'toast', text: text(en, '已恢复默认', 'Default restored') }];
      },
    },
  });
  ctx.dshGo.media('voice-preview', (_scope, { key, signal }) => voices.media(key, { signal }));
}
