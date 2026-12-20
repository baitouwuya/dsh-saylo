<div align="center">

# 🎙️ DSH-Saylo · 声落

**话音刚落，字已上屏。**  
为 **DeepSeek Harness (DSH)** 打造的跨平台本地实时流式语音输入法

[![npm version](https://img.shields.io/npm/v/dsh-saylo?style=flat-square&color=34d399&label=npm)](https://www.npmjs.com/package/dsh-saylo)
[![GitHub release](https://img.shields.io/github/v/release/baitouwuya/dsh-saylo?style=flat-square&color=60a5fa&label=Release)](https://github.com/baitouwuya/dsh-saylo/releases)
[![Platforms](https://img.shields.io/badge/Platforms-macOS%20%7C%20Linux%20%7C%20Windows-818cf8?style=flat-square)](#-跨平台原生支持)
[![Core](https://img.shields.io/badge/Core-Rust%2032ms%20%2B%20Qwen3--ASR-f59e0b?style=flat-square)](#-本地架构)
[![License: MIT](https://img.shields.io/badge/License-MIT-94a3b8?style=flat-square)](./LICENSE)

[核心手势](#-一图看懂按键手势) · [功能亮点](#-核心功能) · [跨平台支持](#-跨平台原生支持) · [快速上手](#-三步快速安装) · [本地架构](#-本地架构) · [开发与测试](#-开发与测试)

</div>

---

## ✨ 什么是声落（DSH-Saylo）？

**DSH-Saylo** 不是传统的「录完等转写」语音工具，而是一款真正能替代系统听写的**跨平台原生流式语音输入法**：

- **边说边出字，说完即润色上屏**：原生 60fps 顶部灵动岛细条实时伸展，本地 `Qwen3-ASR` 离线流式识别，零云端音频上传。
- **不仅能输入，还能改写与划选问答**：长按快捷键即可切换语言/风格、原地改写选中文本，或在网页/PDF 划选只读文字弹出**实时流式 Markdown 卡片**。
- **听得清、认得准、不串音**：内置 Rust 32ms 实时降噪核 + 持续自学习机主声纹，键盘声、风扇声与旁人聊天统统屏蔽。
- **开箱即用，免折腾运维**：界面内建 **千问模型状态检测 + 一键安装器（支持 `hf-mirror` 加速）** 与 **npm 新版本小徽标 + DSH 一键更新**。

---

## ⌨️ 一图看懂按键手势

> macOS 默认主键为 **`F5`**，Linux / Windows 默认主键为 **`Right Alt`**（避开浏览器 `F5` 刷新；无右 Alt 键盘可切换 `Right Ctrl`，或点击设置页「**录制按键**」绑定任意单键/组合键）。

| 手势操作 | 当前场景 | 立即触发效果 |
| :--- | :--- | :--- |
| **点按主键** | 任意应用输入框 | 开始实时流式听写 → 再按（或说完停顿自动结束）智能润色并上屏 |
| **长按主键** `≥0.35s` | **未选中文字** | 先说出本轮指令（如*「英文输入」「更口语化」「整理成列表」*），松手后说正文，自动按指令润色输出 |
| **长按主键** `≥0.35s` | **选中可编辑文字** | 说出修改要求（如*「改委婉一点」「精简一下」「译成英文」*），松手**直接原地替换** |
| **长按主键** `≥0.35s` | **划选只读文字**（网页 / PDF） | 灵动岛展开**实时流式 Markdown 卡片**（支持标题、列表、代码块与一键复制） |
| **双击主键** | 任意应用 | 在输入光标旁弹出**悬浮历史快贴面板**，按 `1–9` / `Enter` 瞬贴，点空白或 `Esc` 关闭 |
| **按下 `Esc`** | 任意录音状态 | 立即取消本次输入，不改动剪贴板、不消耗任何 Token |

---

## 🚀 核心功能

<table>
<tr>
<td width="50%" valign="top">

### ⚡ 极速响应 & 灵动岛交互
- **~40ms 麦克风热启**：支持智能/始终热备与后台静默预热本地模型，开口不丢前半句。
- **60fps 顶部细条悬浮窗**：随识别文字平滑伸展，长按指令态在左侧分离出磨砂小胶囊，平时自动隐藏零打扰。
- **盲操轻提示音**：麦克风就绪、进入指令模式、上屏与取消均有轻柔原生音效，无需抬头确认。
- **零丢失剪贴板兜底**：若焦点切换或目标不可编辑，自动保留文本到剪贴板并提示 `已复制 · ⌘V / Ctrl+V`。

</td>
<td width="50%" valign="top">

### 🛡️ 本地 Rust 32ms 音频核 & 声纹安全
- **神经降噪 + 端点检测**：本地 `GTCRN` 实时滤除键盘/风扇噪音，`Silero VAD` 自动拦截纯噪音并支持停顿自动提交。
- **持续学习机主声纹（CAM++）**：无需刻意录示范句，日常说话自动累积至 24 条多场景样本（中英文/不同麦克风/室内外），满 3 条自动生效声纹锁定。
- **隐私友好**：音频降噪、声纹比对与 Qwen3-ASR 转写 100% 本机离线完成；密码框自动跳过上下文与历史记录。

</td>
</tr>
<tr>
<td width="50%" valign="top">

### 🧠 越用越懂你的润色与词库
- **三档润色 + 自由选模型**：支持「轻度清理（保留完整思路，仅去语气词/错别字）」「标准润色」「精简提炼」，可选用 DSH 中任意模型与自定义偏好。
- **上下文感知 + 个人词库**：结合前台应用与近 10 分钟输入自动累积专有名词、人名与纠错习惯。
- **0ms 强替换 & 语音快捷短语**：配置必纠错规则（如 `OpenLease → OpenLess`）与语音 Snippets（说出触发词原样展开邮箱/模板）。
- **接管 DSH 聊天麦克风**：开启 `replaceDshStt` 后，点击 DSH 聊天框麦克风同样享受实时流式转写、降噪与声纹过滤。

</td>
<td width="50%" valign="top">

### 📦 一键安装模型 & DSH 一键更新
- **千问模型状态一目了然**：侧边栏实时显示运行环境（MLX / CUDA）、各模型权重是否已下载及体积、3/3 音频模型状态。
- **图形化一键安装器**：点一下自动创建 Python 3.12 虚拟环境、安装 MLX/PyTorch CUDA 运行时、拉取 ONNX 与 Qwen3-ASR 权重（内置 `hf-mirror` 国内加速开关），**装完即用、无需重启**。
- **npm 自动检新 + DSH 一键更新**：标题旁以轻量小徽标提示新版本，点击直接调用 DSH 内置 `pluginManager` 热更新（支持取消、失败自动回滚，也可随时关闭检测）。

</td>
</tr>
</table>

---

## 💻 跨平台原生支持

全平台均预编译原生二进制并内置在 npm 包中，开箱即用：

| 平台 | 原生悬浮窗与热键 | 32ms 音频核 | 默认按键 | 本地 Qwen3-ASR 后端 | 额外系统依赖 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **macOS** *(Apple Silicon)* | Swift / AppKit / CoreAudio | `dsh-voice-audio-macos` | `F5` / `双击 F5` | **MLX** (`1.7B-8bit` / `0.6B`) | 辅助功能 & 麦克风权限 |
| **Linux** *(x86_64 Wayland/KDE)* | C++20 Qt6 + `LayerShellQt` + `evdev` | `dsh-voice-audio-linux` | `Right Alt` / `双击 Right Alt` | **PyTorch CUDA / CPU** (`1.7B` / `0.6B`) | `qt6-base` `layer-shell-qt` `libpulse` `wl-clipboard` `ydotool` |
| **Windows 10 / 11** *(x86_64)* | 纯 Win32 / GDI+ / WinMM (`WH_KEYBOARD_LL`) | `dsh-voice-audio-win.exe` | `Right Alt` / `双击 Right Alt` | **PyTorch CUDA / CPU** (`1.7B` / `0.6B`) | **零额外依赖**（免 VC++ / Qt） |

---

## 🛠️ 三步快速安装

> 环境要求：Node.js 24+ · DeepSeek Harness `0.3.0-rc.3+`

### 第 1 步：安装 `dsh-saylo` 插件

在 DeepSeek Harness 插件市场搜索并安装 **`dsh-saylo`**，或通过 CLI 一行安装：

```sh
dsh plugin --profile desktop add dsh-saylo
```

> 若手动编辑 `~/.dsh/profiles/desktop/package.json`（Windows 为 `%USERPROFILE%\.dsh\profiles\desktop\package.json`），在 `dependencies` 中加入 `"dsh-saylo": "^0.8.1"`，并在 `dsh.profile.bundles` 中启用 `"dsh-saylo"` 后执行 `pnpm install`。

### 第 2 步：界面一键安装千问模型与音频核

1. 重启 DeepSeek Harness，在左侧栏打开 **声落（Saylo）**。
2. 切换到 **「按键与引擎」** 分页（或直接点击顶部「千问模型未就绪 · 去一键安装」）。
3. 点击 **「一键安装千问模型与环境」**（中国大陆网络建议同时点亮 `国内镜像加速 (hf-mirror)`）。
4. 等待进度条完成并自动预热，**无需重启即可直接使用**。

### 第 3 步：按键说话！

- **macOS**：轻按 **`F5`** 开始说话，再按 **`F5`** 润色上屏；长按 **`F5`** 体验指令润色 / 划选改写。
- **Linux / Windows**：轻按 **`Right Alt`**（无右 Alt 键盘可在「按键与引擎」切换 `Right Ctrl` 或点「录制按键」自定义）。

<details>
<summary><b>🐧 Linux (Wayland / KDE Plasma) 系统权限与依赖说明</b></summary>

- **系统依赖**：安装 `qt6-base`、`layer-shell-qt`、`libpulse`、`wl-clipboard`、`ydotool`（X11 可用 `xdotool`），KDE Wayland 建议安装 `kdotool` 以精准获取前台窗口上下文。
- **Wayland 全局快捷键（`evdev`）**：为键盘设备与 `/dev/uinput` 配置 udev `uaccess` ACL（或将用户加入 `input` 组）；也可在系统快捷键中绑定：
  ```sh
  printf toggle | socat - UNIX-CONNECT:~/.dsh/voice-enhance/control.sock
  ```
- **自动粘贴**：启用 `ydotool` 后台服务（`systemctl --user enable --now ydotool`）；未启用时会自动降级为零丢失剪贴板（`已复制 · Ctrl+V`）。

</details>

<details>
<summary><b>⚙️ 命令行手动安装模型（可选，等效于界面一键安装）</b></summary>

**下载 3 个本地 ONNX 音频模型（GTCRN + Silero VAD + CAM++ → `~/.dsh/voice-enhance/models`）**：
```sh
node ~/.dsh/profiles/desktop/node_modules/dsh-saylo/scripts/setup-audio-models.mjs
```

**macOS (MLX)**：
```sh
uv venv --python 3.12 ~/.dsh/voice-enhance/.venv-asr
uv pip install --python ~/.dsh/voice-enhance/.venv-asr/bin/python mlx-qwen3-asr sherpa-onnx==2.0.4
```

**Linux / Windows (NVIDIA CUDA / CPU)**：
```sh
uv venv --python 3.12 ~/.dsh/voice-enhance/.venv-asr
uv pip install --python ~/.dsh/voice-enhance/.venv-asr/bin/python torch torchaudio qwen-asr sherpa-onnx==2.0.4
```

</details>

---

## 🏗️ 本地架构

```mermaid
flowchart LR
  Mic["🎙️ 原生麦克风<br/>16kHz PCM · 32ms 分片"] --> Rust["🦀 Rust 32ms 音频核<br/>GTCRN 降噪 · Silero VAD · CAM++ 声纹"]
  Rust -->|"纯噪音 / 非机主拦截"| Drop["🔇 静默丢弃"]
  Rust -->|"机主纯净语音流"| ASR["🧠 本地 Qwen3-ASR<br/>MLX / CUDA 实时流式转写"]
  ASR -->|"实时字幕"| Pill["✨ 60fps 原生灵动岛<br/>macOS / Qt6 / Win32"]
  ASR -->|"收尾定稿"| Polish["✍️ 智能润色 & 个人词库<br/>上下文纠错 · 强替换 · Snippets"]
  Polish -->|"可编辑输入框"| Paste["⌨️ 光标原地粘贴<br/>(零丢失剪贴板兜底)"]
  Polish -->|"划选只读文字"| Card["📄 灵动岛流式<br/>Markdown 卡片"]
```

- **彻底解耦的插件接口**：对外暴露 `voiceEnhance.registerHotkey()` 服务接口，配套插件（如电脑操控 [dsh-preset-cua](https://github.com/baitouwuya/dsh-preset-cua)）可独立绑定热键并复用语音识别能力，互不耦合。

---

## 🧪 开发与测试

```sh
git clone https://github.com/baitouwuya/dsh-saylo.git
cd dsh-saylo

npm run build:native         # macOS 原生 Swift 浮窗（Linux 用 build:native:linux，Windows 用 build:native:win）
npm run build:rust           # 可选：重新编译 Rust 32ms 音频核
npm run setup:audio-models   # 下载 GTCRN + Silero VAD + CAM++ 模型
npm test                     # 运行全部 117 项单元测试
```

本地软链调试：在 `~/.dsh/profiles/desktop/package.json` 中配置 `"dsh-saylo": "file:/path/to/dsh-saylo"` 并执行 `pnpm install`（声落会自动识别 `file:` 本地开发链接，更新检测不会覆盖你的本地源码）。

---

<div align="center">

Made with ❤️ for **DeepSeek Harness** · [MIT License](./LICENSE)

</div>
