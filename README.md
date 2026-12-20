# DSH-Saylo · 声落

> **话音刚落，字已上屏。**  
> Local real-time streaming macOS Voice Input Method + Rust 32ms denoising & continuous adaptive owner voiceprint + Hold-to-Direct + Streaming Dynamic Island Markdown Card + Quick History Picker for **DeepSeek Harness**.

## Highlights

- **Zero-wait startup & parallel pipeline**: ~40ms microphone cold start + parallel startup pre-warming of the Rust 32ms audio core & MLX `Qwen3-ASR` Metal shaders + speculative parallel polish during end-of-sentence pauses + 45ms toggle release tail.
- **60fps Dynamic Island top pill & Authentic Apple earcons**: Slim auto-expanding top-center caption bar, detached left frosted-glass directive mini-pill, and native macOS CoreAudio studio earcons on mic-ready, directive mode, paste, and `Esc` cancel.
- **Hold-to-Direct, Hold-to-Rewrite & Read-Only Selection Card (`F5`)**:
  - **Tap `F5`**: start normal streaming dictation → tap `F5` again (or pause with VAD auto-stop) to paste.
  - **Hold `F5` without selection (≥0.35s)**: speak a one-turn polish/language directive (e.g. *"英文输入"*, *"更口语化"*, *"整理成列表"*), release to dictate the body seamlessly, tap `F5` to finish. Silent long-presses auto-cancel cleanly (configurable).
  - **Hold `F5` with editable selection (≥0.35s)**: speak any polish/rewrite request (e.g. *"更有礼貌一点"*, *"翻译成英文"*), release to rewrite and replace the selection immediately without a second recording phase.
  - **Hold `F5` with read-only selection (≥0.35s)**: expands the Dynamic Island into a **live-streaming native Markdown Result Card** (headings, lists, inline code, code blocks, quotes, one-click copy) for instant translation, explanation, or summarization anywhere on macOS.
- **Quick History Picker (`Double-tap F5`)**: Non-activating floating spotlight list anchored near your active typing caret anywhere on macOS — press `1`–`9` or `Enter` to paste any recent dictation, click outside or press `Esc` to dismiss.
- **Zero-loss clipboard fallback**: If target focus changed or a non-editable control is focused, Saylo preserves your polished text on the clipboard and flashes **`已复制 · ⌘V`** instead of ever losing it.
- **Local Rust 32ms Audio Core & 24-Sample Continuous Adaptive Voiceprint**: Real-time `GTCRN` neural denoising, `Silero VAD` silence gating, and `CAM++` bilingual owner voiceprint that bootstraps automatically from daily `F5` dictation and adapts continuously across mics, rooms, and languages — zero cloud audio required.
- **Adaptive IME Memory + Deterministic Replacements + Voice Snippets**: Learns per-app context and frequent terms (skipping password fields), enforces 0ms exact replacement rules (`OpenLease → OpenLess`), repairs homophone ASR typos semantically, and expands voice snippets verbatim.
- **Live Streaming DSH Composer Mic (`replaceDshStt`)**: Shadows DSH's built-in chat microphone button with real-time streaming captions, denoising, and voiceprint filtering.
- **Decoupled Hotkey API**: Exposes `voiceEnhance.registerHotkey()` so companion plugins like [Desktop Control (`dsh-preset-cua`)](https://github.com/baitouwuya/dsh-preset-cua) can bind independent hotkeys cleanly without coupling.

## Install

Supports **macOS** (Apple Silicon prebuilt binaries), **Linux x86_64** (Wayland/KDE Plasma `LayerShellQt` + PipeWire + `evdev`), and **Windows 10/11 x86_64** (zero-dependency pure Win32/GDI+/WinMM prebuilt `.exe` binaries), Node.js 24+, and DeepSeek Harness 0.3.0-rc.3+.

### Option 1: Install from npm (Recommended)

Add `dsh-saylo` to `~/.dsh/profiles/desktop/package.json` (`%USERPROFILE%\.dsh\profiles\desktop\package.json` on Windows):

```json
{
  "dependencies": {
    "dsh-saylo": "^0.6.0"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-experimental-voice-input-bundle",
        "dsh-saylo"
      ]
    }
  }
}
```

Then install dependencies and download the local ONNX audio models (`GTCRN` + `Silero VAD` + `CAM++` → `~/.dsh/voice-enhance/models`):

```sh
cd ~/.dsh/profiles/desktop
pnpm install
node node_modules/dsh-saylo/scripts/setup-audio-models.mjs
```

#### Linux Additional Setup (Wayland / KDE Plasma)
- **Default hotkey on Linux / Windows**: **`Right Alt`** (`right_option`, avoids `F5` browser refresh and never triggers menu bars!) — tap `Right Alt` to start/stop dictation, hold `Right Alt` (≥0.35s) for Hold-to-Direct / Hold-to-Rewrite / Read-Only Markdown Card, double-tap `Right Alt` for Quick History Picker (compact keyboards without Right Alt can switch to `Right Ctrl` or click **Record** in settings to bind any key/combo).
- **Runtime packages**: `qt6-base`, `layer-shell-qt`, `libpulse`, `wl-clipboard`, `ydotool` (or `wtype` / `xdotool` for X11), optional `kdotool` (KDE Plasma Wayland active window detection).
- **Global hotkey on Wayland (`evdev`)**: grant udev `uaccess` ACL to keyboard devices & `/dev/uinput` (or add user to `input` group) — or bind a KDE shortcut to `printf toggle | socat - UNIX-CONNECT:~/.dsh/voice-enhance/control.sock`.
- **Auto-paste on Wayland**: enable `ydotool` daemon (`systemctl --user enable --now ydotool` or `ydotoold`); without it Saylo falls back cleanly to zero-loss clipboard (`已复制 · Ctrl+V`).
- **Sherpa-ONNX C-API (for Rust 32ms denoiser/VAD/voiceprint)**: install `sherpa-onnx==2.0.4` into `~/.dsh/voice-enhance/.venv-asr` (`uv venv --python 3.12 ~/.dsh/voice-enhance/.venv-asr && uv pip install --python ~/.dsh/voice-enhance/.venv-asr/bin/python sherpa-onnx==2.0.4`).

#### Windows 10 / 11 Setup
- **Zero extra runtime dependencies**: Both `bin/dsh-voice-audio-win.exe` (Rust 32ms audio core) and `bin/dsh-voice-widget-win.exe` (pure Win32/GDI+/WinMM 60fps Dynamic Island + `WH_KEYBOARD_LL` global hotkeys + `SendInput` auto-paste) are prebuilt and included — no VC++ Redistributable or Qt install needed.
- **Default hotkey**: **`Right Alt`** (tap to start/stop, hold ≥0.35s for Hold-to-Direct / Hold-to-Rewrite / Read-Only Markdown Card, double-tap for Quick History Picker; compact keyboards without Right Alt can switch to `Right Ctrl` or click **Record** in Tab 2).
- **Audio models & local Qwen3-ASR (NVIDIA CUDA / CPU)**:
  ```powershell
  node "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-saylo\scripts\setup-audio-models.mjs"
  uv venv --python 3.12 "$env:USERPROFILE\.dsh\voice-enhance\.venv-asr"
  uv pip install --python "$env:USERPROFILE\.dsh\voice-enhance\.venv-asr\Scripts\python.exe" sherpa-onnx==2.0.4 torch torchaudio qwen-asr
  ```

#### Optional macOS MLX `Qwen3-ASR` Local Streaming Runtime

```sh
uv venv --python 3.12 ~/.dsh/voice-enhance/.venv-asr
uv pip install --python ~/.dsh/voice-enhance/.venv-asr/bin/python mlx-qwen3-asr sherpa-onnx==2.0.4
```

Restart DeepSeek Harness and open **声落 · DSH-Saylo** in the sidebar.

### Option 2: Install from Source

```sh
git clone https://github.com/baitouwuya/dsh-saylo.git
cd dsh-saylo
npm run build:native
npm run build:rust          # optional if prebuilt binary is present
npm run setup:audio-models  # downloads GTCRN + Silero VAD + CAM++ ONNX models
npm test
```

Link in `~/.dsh/profiles/desktop/package.json`:

```json
{
  "dependencies": { "dsh-saylo": "link:/path/to/dsh-saylo" },
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-experimental-voice-input-bundle",
        "dsh-saylo"
      ]
    }
  }
}
```

Run `pnpm install` in `~/.dsh/profiles/desktop` and restart DeepSeek Harness.

## Tests & License

```sh
npm test
```

[MIT](./LICENSE)
