# AndroidOSCText v2.0

**用手机键盘打字，实时把文字发送到 VRChat 的 Chatbox 上。**

宿舍不方便说话？无需麦克风，PC 启动后**手机扫码即连**（支持免装 App 的 PWA 网页端，也提供重构后的 Android 原生 Kotlin App）。

---

## v2.0 核心重构亮点

- **修复 OSC 1.1 协议编码**：正确输出 `,sTT` / `,sTF` / `,sFT` / `,sFF`，静音发送（`sfx=false`）与只填不发真正生效。
- **一键静默清空 Chatbox**：支持发送空串 `""` + `sfx=false`，随时撤回头顶文字。
- **真正的自动打字提示（`...`）**：输入时自动触发并续期 `/chatbox/typing`，停顿或发送后自动熄灭。
- **零门槛扫码配对**：PC 启动直接在终端打印二维码，网页端也内置多网卡二维码弹窗；手机相机扫一下即可免输 32 位令牌连接（Android App 支持 `aost://pair` 深度链接及剪贴板一键粘贴配对）。
- **WebSocket 实时双向同步**：PC、手机浏览器、Android App 实时共享连接状态、分段进度、常驻挂牌状态、快捷短语与发送历史，且连接时真正校验令牌（杜绝“假连接”）。
- **实用增强**：
  - **实时流式输出（边打边显）**：Web 端与 Android 端均支持一键开启「流式输出」，打字或手机语音转文字时无需点发送即可按 VRChat 限频自动静默同步到头顶（默认带 `...` 尾标、最新帧合批不排队、超长自动滚动末尾 144 字 / 9 行），点「定稿发送」即可去尾标并按需触发提示音；
  - **长文自动分段**：超过 144 码点或 9 行时按自然断句自动分页、按间隔顺序发送，绝不切坏 Emoji，支持随时打断取消；
  - **常驻挂牌（Sticky / AFK）**：每 12 秒静默刷新，防止 VRChat Chatbox 自动消失；
  - **快捷短语 & 交互式历史**：一键发送/长按删除自定义短语，历史记录可点选回填或一键重发；
  - **多网卡智能排序与可达性探测**：自动跳过 WSL / VMware / VPN 等虚拟网卡；
  - **CLI 直发不冲突**：`--say` / `--say-silent` / `--clear` 直接走 UDP，不会与运行中的桥接进程抢占端口。

---

## 快速开始

### 方式一：直接下载预编译成品（推荐）

前往 [GitHub Releases](https://github.com/MarcoHuanxing/AndroidOSCText/releases/latest) 下载最新版本：

- **PC 端（Windows）**：下载 `aost-bridge-<版本>-win-x64.exe` 放到普通目录（如桌面新建的 `aost` 文件夹，**不要放 `C:\Program Files`**，首次运行会在同目录生成 `config.json`），双击运行即可，无需安装 Node.js。
- **手机端（二选一）**：
  - **免安装 PWA（推荐）**：直接用手机相机扫描 PC 终端二维码，自动带令牌打开网页并建立 WebSocket 实时连接；可通过浏览器菜单「添加到主屏幕」作为独立 App 使用。
  - **Android 原生 App**：下载 `AndroidOSCText-<版本>.apk` 安装；支持扫描 PC 网页端「Android App」模式二维码（`aost://pair?...`）一键配对，或在设置里点「发现 PC」/「粘贴配对」。

### 方式二：从源码运行

#### 1. 启动 PC 桥接（零运行时依赖，Node.js ≥ 18）

```bash
cd pc-bridge
npm start
```

启动后终端会显示本机局域网地址、随机令牌以及**可直接扫码的终端二维码**。也可以在电脑浏览器打开 `http://127.0.0.1:7712` 点击右上角「扫码」切换不同网卡的二维码（支持「浏览器扫码」与「Android App」两种模式）。

如需在 Windows 本机打包单文件 `dist/aost-bridge.exe`（需 Node ≥ 20）：

```bash
cd pc-bridge
npm run build:exe
```

#### 2. 本地构建 Android APK

```bash
cd android-app
./gradlew assembleDebug
```

### 3. 命令行直发（不占用桥接端口）

```bash
node src/index.js --say "临时发一句"
node src/index.js --say-silent "静音发一句"
node src/index.js --clear
```

---

## CI 自动构建与发布

本项目已配置 GitHub Actions 工作流：

- **持续集成（`.github/workflows/ci.yml`）**：每次推送或 PR 到 `main` 时自动运行 PC 桥接单元测试、构建 Android APK 与 Windows 单文件 `.exe`。
- **自动发布（`.github/workflows/release.yml`）**：推送 `v*` 标签（例如 `git tag v2.0.1 && git push origin v2.0.1`）或在 Actions 页面手动触发 `workflow_dispatch`，自动完成测试、双端构建、生成 `SHA256SUMS.txt` 并发布到 GitHub Releases。

---

## 运行自动化测试

零外部依赖，使用 Node 内置测试框架（全程占用随机临时端口 `0`，不干扰本机 VRChat 或运行中的桥接）：

```bash
cd pc-bridge
npm test
```

测试覆盖 OSC 1.0/1.1 字节级编解码、QR 码矩阵与 SVG/终端渲染、Chatbox 状态机（静音/清空/打字续期/长文 Emoji 分段与取消）以及 HTTP + RFC 6455 WebSocket 集成验证。

---

## License

MIT
