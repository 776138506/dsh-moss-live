# DSH Realtime Assistant

Run MOSS Live or OpenAI Realtime full-duplex speech through one DSH plugin. On phones it reuses DSH Go's existing call button, call page and audio pipeline. On desktop it adds a microphone action to the original conversation header.

## Features

- Choose **MOSS Live / OpenAI Realtime** under **Developer settings**. Both protocols share settings, credentials, voice selection, call entry points and Session recording.
- The Host exclusively owns the API key, model WebSocket and configuration. Apps and browsers receive only PCM and public call events.
- The existing phone call button uses a declared and negotiated `realtime` provider; without one, the original call path remains available.
- Full-duplex capture and playback, mute, interruption, transcripts and actual playback receipts.
- The OpenAI adapter uses GA Realtime WebSocket events. The Host resamples DSH's PCM16/16 kHz input to 24 kHz; output remains 24 kHz.
- OpenAI turn-taking maps to `semantic_vad` eagerness `auto / high / low`. Manual interruption uses `response.cancel` and `conversation.item.truncate` with actual playback progress; server VAD also stops local playback.
- Browser capture/playback with explicit degradation when a secure context, microphone permission or AudioWorklet is unavailable.
- On hangup, the Host appends final transcripts to the current original DSH Session and sends the recording result before closing. No separate history, duplicate write or extra model turn.
- User/assistant transcripts and closed Turn/Step boundaries use standard DSH events, so they appear in both the original conversation and Trajectory. No fabricated tool calls or private records reserved for DSH's internal experimental packages.
- Voices no longer use a plain text field. The phone plugin detail page has native voice cards/list; desktop settings have a voice dialog. Tap to preview, then confirm. Custom voices and the service default are supported.
- Bundled neutral avatars are decorative, not official character artwork. MOSS catalogue entries come from its API; OpenAI uses its official built-in voice IDs.
- User and developer settings are separate. Native Schema and desktop selects display Chinese labels while retaining stable English protocol values.

## Install and configure

1. Pack this source tree as a tarball for local installation in DSH. Direct DSH Market installation becomes available only after the npm release is published and indexed.
2. Open the plugin settings and enter the API key under **Model credentials**. It is written only to the Host credential store, never to the app, browser or repository.
3. Select the realtime protocol under **Developer settings**. Leave endpoint and model empty for protocol defaults. A custom compatible service must use an encrypted `wss://` endpoint.
4. Most users only need **Persona** and **Conversation & voice**. Speed, volume, standby, wake policy, delegation and protocol controls are under **Developer settings**.
5. On a phone, open **Voices** on the plugin detail page. On desktop, click **Choose voice** in settings. Preview generates one audio clip and never opens another realtime call.
6. On a phone, use the original call button in a conversation. On desktop, click the microphone icon immediately left of the session-panel button in the conversation header.
7. Return to the same conversation after hanging up to see the recording result; saved turns appear in both the conversation and its **Trajectory** tab.

### Requirements

- DSH Host: `>= 0.3.0-rc.1 < 0.4`.
- Phone: DSH Go with native-plugin protocol v1.4 / the `realtime` capability; manifest minimum app version `1.9.3`. Older apps or Host bridges do not provide this path. Apps without cards or form controls fall back to a list.
- Desktop: a modern browser with the DSH web plugin client, a secure context, microphone access and AudioWorklet.

## Compatibility boundary

- MOSS Live uses its official persona, scenario, language, memory, standby, delegation and media configuration fields.
- OpenAI Realtime uses GA session, audio, transcription and interruption fields. Persona, scene description, instructions and reply language are merged into OpenAI instructions. MOSS-only memory, standby, delegation and media parameters are never sent to OpenAI.
- Custom OpenAI Realtime voices are sent as `{ id: "voice_1234" }`; built-in voices are strings. Previews use the selected provider's Speech API and depend on account, service and voice permissions.
- Emotion is not exposed as a fabricated official field. Put emotional and speaking-style instructions in persona or conversation instructions.
- This release focuses on audio, transcripts and original-Session recording. Video, a full background-task manager and a long-term memory UI are not included.

## Troubleshooting

- Disabled plugins, missing keys, unavailable Sessions and rejected configuration produce explicit errors. A declared provider that fails to start never silently switches protocols.
- Without a realtime provider, the phone keeps its original non-realtime call path.
- Browser microphones require HTTPS or localhost. After denying permission, re-enable it in the browser's site settings.
- A failed voice preview does not change the saved call configuration.

## Development

```bash
npm install
npm test
npm run check
npm pack --dry-run
```

Tests use fake sockets and HTTP responses. They never contact real MOSS/OpenAI services or require a real API key.

## License

MIT
