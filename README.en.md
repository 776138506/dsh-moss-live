# DSH Realtime Assistant

Run MOSS Live full-duplex speech as a DSH plugin. On phones it reuses DSH Go's original call button, call page and audio pipeline. On desktop it adds a microphone to the original conversation header. Speech uses the current parent Session, while every delegated task uses an official subagent child Session rather than a custom history page.

## Features

- The Host exclusively owns the API key, MOSS WebSocket and configuration. Apps and browsers receive only public media and events.
- Full-duplex capture and playback, mute, interruption, two-way transcripts and actual playback receipts.
- On an Android DSH Go build with the generic video channel, MOSS H.264 can use the front camera or screen from the original call page on demand. Frames are not stored on the Host; older app versions and desktop remain audio-only.
- The phone uses the original call button. The desktop microphone sits immediately left of the session-panel button.
- Every stable speech turn is immediately appended to the current DSH Session as native user/assistant messages. Hangup only fills omissions and reports persistence status. Recording neither invokes a model nor fabricates Agent Turn/Step events, so it proceeds alongside a running local Agent.
- MOSS Client Delegation defaults to **local DSH Go**. Every task creates its own child Session through the official `spawn` subagent provider. Distinct tasks never share a child, and duplicate task IDs are deduplicated. Prompts, native messages and the complete Trajectory stay in that child; progress and a concise result return to MOSS Live while the call remains connected.
- Hangup or disconnection detaches speech callbacks without waiting for or cancelling local work. The child Session continues. On completion, the parent receives one native `subagent-settled` summary linked to the child, without copying its tool Trajectory. The full execution remains available through the parent Session's Subagents entry. Explicit bridge disposal still cancels work.
- All controls live in the native plugin settings. Enablement/API key, persona, conversation and voices are expanded; only Developer settings is collapsed. There are no separate Advanced, Developer or Voice panel entries.
- Turn-taking is labelled Cautious / Default / Eager in the Chinese UI. Emotion and speaking style belong in persona or response instructions rather than a fabricated protocol field.
- Voices use a static native select with public display names and real voice IDs. The enum contains the service default and three public voices that passed real connection tests. Other tested entries were removed because their reference-audio format or duration was rejected. It contains neither account-private voices nor the placeholder Alice example from the API documentation.
- Phone and desktop share the same settings and voice enum. The static list does not provide account catalogue loading, custom ID input or a preview dialog.

## Install and configure

1. Install or update `dsh-realtime-assistant` from DSH Market / the DSH Go catalogue, or import a packed tarball locally.
2. Enable realtime calls and enter the MOSS API key in plugin settings. The key is written only to the Host credential store and is never returned to the app, browser or repository.
3. Adjust persona, conversation and voice as needed. Developer settings contains MOSS WSS, model, memory, speed, volume, standby, delegation and audio controls. Blank endpoint/model fields use MOSS defaults. For per-user memory, the plugin automatically generates and durably stores a random end-user ID without exposing it in settings.
4. Background delegation defaults to **Local DSH Go**. Tools inherit the current DSH Session's authorization. Tasks requiring human input fail explicitly rather than fabricating a response.
5. Use the original phone call button or the desktop microphone. Stable speech turns and task summaries appear in the parent Session. Open the corresponding child through the parent's Subagents entry to inspect progress, the complete result and Trajectory, including after hangup.

### Requirements

- DSH Host: `>= 0.3.0-rc.1 < 0.4`.
- Phone: DSH Go with native-plugin protocol v1.4 / `realtime`; manifest minimum app version `1.9.3`. Video additionally needs a DSH Go build with the generic `realtime.video.*` channel and Android capture implementation; other builds remain audio-only.
- Phone interfaces not yet upstreamed live in [dsh-go-realtime-compat](https://github.com/776138506/dsh-go-realtime-compat). It is a removable source/build-time compatibility layer, not a hot-pluggable installed-app plugin; desktop does not need it.
- Desktop: a modern browser with the DSH web plugin client, a secure context, microphone access and AudioWorklet.

## Current boundaries

- The user interface in this release exposes MOSS Live only, without protocol switching or OpenAI Realtime settings.
- The static enum comes from the public featured section at `https://create.moss.cn/voice/library`. Updating the upstream catalogue requires a new plugin release.
- Results returned to MOSS Live and summarized in the parent Session are limited to 2000 Unicode characters. The local Agent is asked for a concise answer; longer summaries are truncated without affecting the complete result in the child Session.
- A full background-task manager and a long-term memory UI are not included. Video currently covers Android camera and screen H.264 sources; desktop has no video capture UI yet.

## Troubleshooting

- Disabled plugins, missing keys, unavailable Sessions and rejected settings produce explicit errors; the plugin never silently switches models.
- Without a realtime provider, the phone retains DSH Go's original non-realtime call path.
- Browser microphones require HTTPS or localhost. After denying permission, re-enable it in the browser's site settings.
- If local delegation is unavailable, ordinary realtime speech remains usable with delegation disabled.

## Development

```bash
npm install
npm test
npm run check
npm pack --dry-run
```

Tests use fake sockets and Host services. They never contact the real MOSS service or require a real API key.

## License

MIT
