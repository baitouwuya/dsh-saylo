# Voice Enhance · 语音强化

`@local/dsh-voice-enhance` adds push-to-talk, a floating macOS control panel and live approval cards to **DeepSeek Harness 0.3.0-rc.3+**. It follows the live session you select, whether you are coding, chatting, controlling the desktop or using a custom preset. It does not create sessions or require a Computer Use plugin.

## Install

Use DSH Desktop on macOS, Node.js 24+ and Xcode Command Line Tools (`swiftc`). Enable DSH's **Voice Input** bundle for the host speech services. macOS may ask for Microphone permission and Accessibility or Input Monitoring access for global hotkeys. Apple Silicon is required for local MLX recognition.

```sh
git clone https://github.com/baitouwuya/dsh-voice-enhance.git
cd dsh-voice-enhance
npm run build:native
npm test
```

Merge the following into `~/.dsh/profiles/desktop/package.json`. Replace the example path with the absolute checkout path. Keep existing dependencies and bundles; add the built-in voice bundle only if missing.

```json
{
  "dependencies": { "@local/dsh-voice-enhance": "link:/path/to/dsh-voice-enhance" },
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-experimental-voice-input-bundle",
        "@local/dsh-voice-enhance"
      ]
    }
  }
}
```

Run `pnpm install` in the profile directory to resolve the link, then restart DSH. The bundle loads its own `cordis.patch.yml` with three rows: `voice-enhance-settings`, `voice-enhance` and `voice-enhance-helper`.

**Upgrading from the combined CUA plugin?** Update both checkouts together. Move the voice settings from `cua-copilot-settings` to `voice-enhance-settings`, retaining `enabled` separately in each. Leave the CUA effort and context thresholds in the CUA row. Set up `.venv-asr` under this checkout if you use MLX. Do not enable the old combined widget alongside this bundle.

## Dictate into a session

1. Open a live conversation. Its selection stays pinned when you visit **语音强化 / Voice Enhance** or switch to another application. The session link in the sidebar and the widget's **会话 · Session** button reopen it.
2. Hold **Right Option** and speak, then release. Alternatively, hold the floating orb or the sidebar's **Hold to talk** button (Space when focused). The native widget appears during capture and active work; it does not take keyboard focus.
3. By default the transcript goes to the pinned session as `queue` when idle or `steer` when running. Turn off **Auto-send on release** to review the last transcript and click **Send**. A switched, disposed, replaced or Memory Guard-paused target cannot receive that recording.
4. **Stop now** cancels capture, pending transcription and the active turn. Escape cancels a hold, or stops active work when the widget is monitoring it.

## Approvals

The card prioritizes a pending request in the focused live session, then the oldest pending request across all live sessions. Check the target before answering: a card may be from another conversation. It handles tool, command and sandbox `approval/request` events and single-choice `user-questions/request` prompts with explicit approval intent. Ordinary questions stay in DSH.

Click once without activating the panel, answer in DSH, or hold the **native** push-to-talk control while the card is visible and say **allow / 允许** or **deny / 拒绝**. Persistent permission is available only when the request offers it. To disable spoken decisions but keep buttons, turn off `voiceApproval`.

The widget uses the same DSH Gateway `$events` / `$events/result` request as the desktop GUI. The first valid answer settles it. A voice decision is bound to the displayed card at key-down; stale holds, questions and unrelated phrases cannot authorize. Negation takes precedence, a small set of Chinese ASR homophones is recognized, and approval audio is never LLM-corrected or posted to chat. Sidebar uploads cannot approve. Synthetic input events are ignored.

## Speech recognition and privacy

- **`auto`** follows DSH's selected provider. On a transient DeepSeek cloud error or timeout, an available local SenseVoice provider receives the same WAV. Auto mode then prefers SenseVoice for ten minutes. Explicit `deepseek-asr` and `sensevoice-local` select those host providers directly.
- **`qwen3-asr-local`** runs a resident MLX worker. From the repository root, install the optional environment:

  ```sh
  uv venv --python 3.12 .venv-asr
  uv pip install --python .venv-asr/bin/python mlx-qwen3-asr
  ```

  Select the model in the sidebar. The first use may download weights. The worker starts in its own `native/` directory, outside the session working directory for Memory Guard accounting, and unloads weights after ten idle minutes. The decoder's `context` can include the session title, recent messages, app, window and OCR terms.
- **`custom-openai-stt`** posts multipart WAV to the full `customSttUrl` (for example `http://127.0.0.1:8000/v1/audio/transcriptions`) with the configured model and optional bearer key. App, window and OCR terms can be sent as `prompt`, not recent chat excerpts. Only use a trusted endpoint. Keep API keys in the local profile, never a published patch.
- Both additional providers register with DSH's global `speechToText` registry. The DSH chat microphone has its own provider selection.
- **`voiceCorrection`** uses a DSH LLM for a short correction pass on ordinary dictation. It may send the transcript and session context to the configured model provider even if recognition is local. Disable correction and choose a local recognizer to avoid cloud processing by these features.

The native binary `bin/dsh-voice-widget-macos` uses VoiceProcessingIO echo cancellation, channel-zero isolation and minimum ducking. The capsule renders before background audio startup. A warm microphone buffers 400 ms in memory; release keeps a 160 ms tail. Approval holds exclude pre-roll. `smart` keeps the mic warm during active work and for 30 seconds after a hold, `always` keeps it warm, and `off` starts it on demand. A warm microphone can light the macOS microphone indicator.

## Configuration

Save in the sidebar or override these defaults in the profile's `cordis.patch.yml`:

```yaml
- id: voice-enhance-settings
  name: "@local/dsh-voice-enhance/settings"
  config:
    enabled: true
    floatingWidget: true
    pttHotkey: right_option  # right_option | option+space | f5 | off
    micWarmMode: smart       # smart | always | off
    autoSendVoice: true
    voiceApproval: true
    voiceCorrection: true
    sttProvider: auto
    qwenAsrModel: mlx-community/Qwen3-ASR-1.7B-8bit
    customSttUrl: ""
    customSttModel: ""
    customSttApiKey: ""
```

Disabling `floatingWidget` leaves the sidebar recorder available. The local owner-only `/voice-enhance` endpoint serves status, widget focus notifications and sidebar actions. Settings and coordinator services are `voiceEnhanceSettings` and `voiceEnhance`.

[Desktop Control](https://github.com/baitouwuya/dsh-preset-cua) is optional. When available, its app and screen observations supplement normal session events. Voice Enhance emits `voice-enhance/before-steer` and `voice-enhance/stop` with the target agent and awaits `cuaPlans.stop(agent)` when installed. It does not import the companion plugin.

## Tests and license

`npm test` uses Node's built-in runner. Tests include simulated provider and UI interactions, native widget IPC and Swift PCM checks without opening the microphone. The Gateway fixture uses a fresh Cordis context in the installed macOS app's Electron **Node mode**, not the running DSH host. That fixture is skipped if the app is not installed in `/Applications`. No third-party JavaScript dependencies or live transcription service are needed.

[MIT](./LICENSE)
