<div align="center">

# 🎙️ DSH-Saylo · 声落

**话音刚落，字已上屏。**  
DeepSeek Harness 跨平台本地流式语音输入法

[![npm](https://img.shields.io/npm/v/dsh-saylo?style=flat-square&color=34d399)](https://www.npmjs.com/package/dsh-saylo)
[![Release](https://img.shields.io/github/v/release/baitouwuya/dsh-saylo?style=flat-square&color=60a5fa)](https://github.com/baitouwuya/dsh-saylo/releases)
[![Platforms](https://img.shields.io/badge/macOS%20%7C%20Linux%20%7C%20Windows-818cf8?style=flat-square)](#-跨平台支持)
[![License](https://img.shields.io/badge/MIT-94a3b8?style=flat-square)](./LICENSE)

</div>

---

## ⌨️ 核心用法

> 默认按键：macOS **`F5`** · Linux / Windows **`Right Alt`**（均可在设置中录制自定义）。

| 手势 | 效果 |
| :--- | :--- |
| **点按** | 实时流式听写，再按润色上屏 |
| **长按**（未选字） | 先说要求（如「英文输入」「整理成列表」），松手说正文 |
| **长按**（选中可编辑文字） | 说出改写要求，松手原地替换 |
| **长按**（划选只读文字） | 灵动岛弹出实时流式 Markdown 卡片 |
| **双击** | 在光标旁唤出历史快贴面板（`1–9` / `Enter` 瞬贴） |
| **`Esc`** | 随时取消 |

---

## ✨ 亮点

- **边说边出字**：本地 `Qwen3-ASR` 流式转写 + 60fps 顶部灵动岛细条 + 零丢失剪贴板兜底。
- **本机降噪与声纹**：Rust 32ms 音频核（`GTCRN` 降噪 + `Silero VAD` + `CAM++` 自适应机主声纹），离线屏蔽噪音与旁人声音。
- **智能润色与记忆**：三档润色、自选模型、前台上下文、个人词库、0ms 强替换与语音短语，支持接管 DSH 聊天框麦克风。
- **开箱即用**：内置千问模型状态与一键安装器（支持 `hf-mirror`），以及 npm 新版本小徽标与 DSH 一键更新。

---

## 💻 跨平台支持

| 平台 | 原生组件 | 本地引擎 |
| :--- | :--- | :--- |
| **macOS** *(Apple Silicon)* | Swift / AppKit / CoreAudio | Qwen3-ASR (MLX) |
| **Linux** *(x86_64 Wayland / KDE)* | Qt6 / LayerShellQt / evdev | Qwen3-ASR (CUDA / CPU) |
| **Windows 10 / 11** *(x86_64)* | Win32 / GDI+ / WinMM（零额外依赖） | Qwen3-ASR (CUDA / CPU) |

---

## 🛠️ 安装

```sh
dsh plugin --profile desktop add dsh-saylo
```

重启 DeepSeek Harness → 打开侧边栏 **声落** → **按键与引擎** → 点击 **「一键安装千问模型与环境」**，完成后无需重启即可使用。

<details>
<summary><b>Linux 依赖与进阶说明</b></summary>

- 系统包：`qt6-base` `layer-shell-qt` `libpulse` `wl-clipboard` `ydotool`（KDE Wayland 可选 `kdotool`）
- 权限：为键盘与 `/dev/uinput` 配置 udev `uaccess`（或加入 `input` 组），并启用 `ydotool` 服务

</details>

<details>
<summary><b>源码构建与测试</b></summary>

```sh
git clone https://github.com/baitouwuya/dsh-saylo.git
cd dsh-saylo
npm run build:native
npm run setup:audio-models
npm test
```

配套电脑操控插件：[dsh-preset-cua](https://github.com/baitouwuya/dsh-preset-cua)（通过 `voiceEnhance.registerHotkey()` 解耦调用）。

</details>

---

[MIT](./LICENSE)
