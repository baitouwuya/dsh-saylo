# DSH-Saylo · 声落

> **话音刚落，字已上屏。**  
> Local real-time streaming macOS Voice Input Method + Rust 32ms denoising & owner voiceprint + Hold-to-Direct + Quick History Picker for **DeepSeek Harness**.

## Highlights

- **Zero-wait startup**: ~40ms microphone cold start (optional hardware AEC toggle) + background silent pre-warming of the Rust 32ms audio core & MLX `Qwen3-ASR` Metal shaders.
- **60fps Dynamic Island top pill & Eyes-free earcons**: Slim auto-expanding top-center caption bar with subtle synthesized chimes on mic-ready, directive mode, paste, and `Esc` cancel.
- **Hold-to-Direct & Hold-to-Rewrite (`F5`)**:
  - **Tap `F5`**: start normal streaming dictation → tap `F5` again (or pause with VAD auto-stop) to paste.
  - **Hold `F5` without selection (≥0.35s)**: speak a one-turn polish/language directive (e.g. *"英文输入"*, *"更口语化"*, *"整理成列表"*), release to dictate the body seamlessly, tap `F5` to finish. Silent long-presses auto-cancel cleanly (configurable).
  - **Hold `F5` with selected text (≥0.35s)**: speak any polish/rewrite request (e.g. *"更有礼貌一点"*, *"翻译成英文"*), release to rewrite and replace the selection immediately without entering a second recording phase.
- **Quick History Picker (`Double-tap F5` / `⌥ H`)**: Non-activating floating spotlight list anywhere on macOS — press `1`–`9` or `Enter` to paste any recent dictation straight into your active cursor.
- **Zero-loss clipboard fallback**: If target focus changed or a non-editable control is focused, Saylo preserves your polished text on the clipboard and flashes **`已复制 · ⌘V`** instead of ever losing it.
- **Local Rust 32ms Audio Core**: Real-time `GTCRN` neural denoising, `Silero VAD` silence gating & pause endpointing, and `CAM++` bilingual owner voiceprint lock — zero cloud audio required.
- **Adaptive IME Memory + Deterministic Replacements + Voice Snippets**: Learns per-app context and frequent terms (skipping password fields), enforces 0ms exact replacement rules (`OpenLease → OpenLess`), and expands voice snippets verbatim.
- **Live Streaming DSH Composer Mic (`replaceDshStt`)**: Shadows DSH's built-in chat microphone button with real-time streaming captions, denoising, and voiceprint filtering.
- **Decoupled Hotkey API**: Exposes `voiceEnhance.registerHotkey()` so companion plugins like [Desktop Control (`dsh-preset-cua`)](https://github.com/baitouwuya/dsh-preset-cua) can bind independent hotkeys cleanly without coupling.

## Install

Requires macOS (Apple Silicon recommended for MLX), Node.js 24+, Xcode Command Line Tools (`swiftc`), and DeepSeek Harness 0.3.0-rc.3+.

```sh
git clone https://github.com/baitouwuya/dsh-saylo.git
cd dsh-saylo
npm run build:native
npm run build:rust          # optional if prebuilt binary is present
npm run setup:audio-models  # downloads GTCRN + Silero VAD + CAM++ ONNX models
npm test
```

Optional MLX `Qwen3-ASR` local streaming runtime:

```sh
uv venv --python 3.12 .venv-asr
uv pip install --python .venv-asr/bin/python mlx-qwen3-asr sherpa-onnx
```

Link in `~/.dsh/profiles/desktop/package.json`:

```json
{
  "dependencies": { "@local/dsh-voice-enhance": "link:/path/to/dsh-saylo" },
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

Run `pnpm install` in `~/.dsh/profiles/desktop` and restart DeepSeek Harness.

## Tests & License

```sh
npm test
```

[MIT](./LICENSE)
