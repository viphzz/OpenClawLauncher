# OpenClaw 便携启动器（OpenClawLauncher）

> A portable, USB-stick launcher for [OpenClaw](https://docs.openclaw.ai) — built with Electron.
> 一个放在 U 盘里、双击即用的 OpenClaw 启动面板。

把 OpenClaw 运行环境随身带在 U 盘上：首次在一台电脑使用时把运行环境解压到本机（仅一次，之后秒开），你的配置与会话都存在 U 盘，换设备插上免重配。

## 功能特性

- **U 盘便携**：运行环境（Node + OpenClaw）解压到本机 `%LOCALAPPDATA%\OpenClawLauncher\runtime`；配置/数据存在 U 盘，换机免重配。
- **3 步向导**：环境检测（自动解压运行环境）→ 配置模型 → 运行；可自由前进/后退。
- **多供应商模型配置**：DeepSeek / Kimi / 通义千问 / 智谱 / 混元 / 豆包 / Claude / OpenAI / Gemini / 自定义中转站，内置「测试连接」一键诊断（区分网络 / Key / 模型名问题）。
- **托盘驻留**：关闭窗口不退出，网关后台继续运行；托盘可重开面板、停止退出。
- **聊天平台接入**：微信（内置插件，扫码登录，带二维码与过期倒计时）、Telegram、飞书、QQ 机器人、Discord。
- **联系客服**：面板内一键弹出客服二维码。

## 技术要点

- Electron 主进程 + `contextIsolation` 白名单 IPC（`preload.js`），渲染层不直接碰 Node API。
- 纯 Node 解压 runtime.zip（读 central directory + `inflateRaw`），无需外部依赖。
- 网关命令：`openclaw gateway run --port 18789 --force`，并注入 `OPENCLAW_CONFIG_PATH` / `OPENCLAW_STATE_DIR` 指向 U 盘 `data/`。
- 微信二维码用 `qrcode` 由登录链接重新生成清晰图片，附 ASCII 兜底。

## 开发

```bash
npm install      # 安装 electron / electron-builder / qrcode（需联网）
npm start        # 开发模式运行向导
```

> 开发模式下，启动器把「U 盘根目录」解析为本仓库的上一级目录（`__dirname/..`）。需要在那里放置 `runtime.zip` 与 `data/` 才能完整跑通网关与频道；仅调 UI 则无需。

## 打包

```bash
# 首次打包前（或清过缓存后）跑一次，绕过 winCodeSign 符号链接报错
powershell -ExecutionPolicy Bypass -File prepare-build-cache.ps1

npm run dist     # 输出 dist/OpenClawLauncher.exe（portable 单文件）
```

把 `dist/OpenClawLauncher.exe` 与 `runtime.zip`、`data/` 放在同一目录（U 盘根目录）即可分发。

## 关于 runtime.zip 与 data/

本仓库只包含**启动器 UI 源码**。完整的便携产品还需要两样**不在本仓库**的东西：

- `runtime.zip`：打包好的 Node 运行时 + OpenClaw（体积大，请自行用 OpenClaw 官方运行时制作）。
- `data/`：OpenClaw 的配置与工作区（`openclaw.json`、`.env`、技能等）。

启动器期望它们与 `OpenClawLauncher.exe` 处于 U 盘根目录同级。客服二维码可命名 `客服二维码.png` 放在 U 盘根目录覆盖内置的 `assets/kefu-qr.png`。

## 目录结构

```
main.js                  主进程：路径解析、检测、解压、起网关、托盘、频道
preload.js               contextBridge 安全 IPC 桥
src/index.html           向导 UI
src/renderer.js          UI 与导航状态机、各步骤逻辑
src/styles.css           样式
assets/icon.ico          应用图标（小龙虾 logo）
assets/kefu-qr.png       内置客服二维码（可被 U 盘根目录同名文件覆盖）
prepare-build-cache.ps1  打包前预处理（绕过 winCodeSign 符号链接报错）
```

## License

[MIT](./LICENSE) © OpenClaw Master
