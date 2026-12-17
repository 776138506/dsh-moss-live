# DSH MOSS Live

Run MOSS Live full-duplex speech as a standalone DSH plugin. On phones it reuses DSH Go's existing call button, call page and audio pipeline. On desktop it adds a microphone action to the original conversation header.

## Features

- The Host exclusively owns the API key, model WebSocket and configuration. Apps and browsers receive only PCM and public call events.
- The existing phone call button uses a declared and negotiated `realtime` provider; without one, the original call path remains available.
- Full-duplex capture and playback, mute, interruption, transcripts and actual playback receipts.
- Browser capture/playback with explicit degradation when a secure context, microphone permission or AudioWorklet is unavailable.
- On hangup, the Host appends final transcripts to the current original DSH Session and sends the recording result before closing. No separate history, duplicate write or extra model turn.
- User/assistant transcripts and closed Turn/Step boundaries use standard DSH events, so they appear in both the original conversation and Trajectory. No fabricated tool calls or private records reserved for DSH's internal experimental packages.
- Separate user and developer settings, including official persona, scenario, language, voice, speed, volume, standby, memory-scope and delegation fields.

## Install and configure

1. Pack this source tree as a tarball for local installation in DSH. Direct DSH Market installation becomes available only after the npm release is published and indexed.
2. Open the plugin settings and enter the API key under **Model credentials**. It is written only to the Host credential store, never to the app, browser or repository.
3. Most users only need **Persona** and **Conversation & voice**. Leave **Developer settings** unchanged unless you need a different compatible endpoint, model, output rate or delivery lead.
4. On a phone, use the original call button in a conversation. On desktop, click the microphone icon immediately left of the session-panel button in the conversation header.
5. Return to the same conversation after hanging up to see the recording result; saved turns appear in both the conversation and its **Trajectory** tab.

### Requirements

- DSH Host: `>= 0.3.0-rc.1 < 0.4`.
- Phone: DSH Go with native-plugin protocol v1.4 / the `realtime` capability; manifest minimum app version `1.9.3`. Older apps or Host bridges do not provide this path.
- Desktop: a modern browser with the DSH web plugin client, a secure context, microphone access and AudioWorklet.

## Compatibility boundary

- This package currently implements the **MOSS Live wire protocol**. `endpoint` may target a wire-compatible service.
- Other full-duplex protocols require an adapter; changing only the URL is not sufficient. DSH Go's Host `realtime` contract is vendor-neutral, so another adapter can reuse the same phone path.
- Emotion is not exposed as a fabricated official field. Put emotional and speaking-style instructions in persona or conversation instructions.
- This release focuses on audio, transcripts and original-Session recording. Video, a full background-task manager and a long-term memory UI are not included.

## Troubleshooting

- Disabled plugins, missing keys, unavailable Sessions and rejected configuration produce explicit errors. A declared provider that fails to start never silently switches protocols.
- Without a realtime provider, the phone keeps its original non-realtime call path.
- Browser microphones require HTTPS or localhost. After denying permission, re-enable it in the browser's site settings.

## Development

```bash
npm install
npm test
npm run check
npm pack --dry-run
```

Tests use fake sockets and never require a real MOSS API key.

## License

MIT
