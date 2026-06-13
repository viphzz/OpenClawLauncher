'use strict';

const { app, BrowserWindow, ipcMain, shell, Tray, Menu } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const zlib = require('node:zlib');
const net = require('node:net');
const { spawn } = require('node:child_process');
// 生成真正清晰可扫的二维码图片；未打包到位时降级为 ASCII 二维码
let QRCode = null;
try { QRCode = require('qrcode'); } catch { /* 降级 ASCII */ }

// 便携启动器跑在各种陌生电脑上，部分机器 GPU 驱动有问题会导致渲染进程崩溃。
// 启动器 UI 很简单，不需要硬件加速，统一关掉以保证在任意机器都能稳定显示。
app.disableHardwareAcceleration();

// ---------- 路径解析 ----------
// U 盘根 = exe 所在目录（打包后 = exe 同级；开发时 = 项目根 OpenClawLauncher_母盘）
function usbRoot() {
  if (app.isPackaged) {
    // portable exe：可执行文件所在目录
    return path.dirname(process.env.PORTABLE_EXECUTABLE_FILE || process.execPath);
  }
  // 开发模式：launcher/ 的上一级
  return path.resolve(__dirname, '..');
}

const GATEWAY_PORT = 18789;

function paths() {
  const root = usbRoot();
  const localAppData = process.env.LOCALAPPDATA || path.join(require('node:os').homedir(), 'AppData', 'Local');
  const runtimeHome = path.join(localAppData, 'OpenClawLauncher', 'runtime');
  return {
    root,
    runtimeZip: path.join(root, 'runtime.zip'),
    dataDir: path.join(root, 'data'),
    envFile: path.join(root, 'data', '.env'),
    configFile: path.join(root, 'data', 'openclaw.json'),
    runtimeHome,
    nodeExe: path.join(runtimeHome, 'node', 'node.exe'),
    openclawMjs: path.join(runtimeHome, 'openclaw', 'node_modules', 'openclaw', 'openclaw.mjs'),
  };
}

// OpenClaw 子进程的环境：必须把 config 与 state 指向母盘 data 目录，
// 否则网关会去读用户主目录 ~/.openclaw 而报「Missing config」(退出码 78)。
function openclawEnv() {
  const p = paths();
  return {
    ...process.env,
    OPENCLAW_CONFIG_PATH: p.configFile,
    OPENCLAW_STATE_DIR: p.dataDir,
    OPENCLAW_GATEWAY_PORT: String(GATEWAY_PORT),
  };
}

// ---------- 窗口 + 托盘 ----------
let mainWindow = null;
let tray = null;
let isQuitting = false;        // 仅托盘「退出」时为 true，才真正杀网关退出
let trayTipShown = false;      // 首次最小化到托盘的提示只弹一次

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 760,
    height: 640,
    resizable: false,
    autoHideMenuBar: true,
    title: 'OpenClaw 启动器',
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
    },
  });
  mainWindow.loadFile(path.join(__dirname, 'src', 'index.html'));

  // 关闭窗口 ≠ 退出：隐藏到托盘，网关继续在后台运行
  mainWindow.on('close', (e) => {
    if (isQuitting) return;
    e.preventDefault();
    mainWindow.hide();
    if (tray && !trayTipShown) {
      trayTipShown = true;
      tray.displayBalloon?.({
        title: 'OpenClaw 仍在后台运行',
        content: '网关保持运行中。双击托盘图标可重新打开面板，右键可停止并退出。',
      });
    }
  });
}

// 显示主面板：窗口若已被销毁则重建，避免「Object has been destroyed」
function showWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
  } else {
    mainWindow.show();
    mainWindow.focus();
  }
}

function createTray() {
  if (tray) return;
  tray = new Tray(path.join(__dirname, 'assets', 'icon.ico'));
  tray.setToolTip('OpenClaw 启动器');
  const menu = Menu.buildFromTemplate([
    { label: '打开面板', click: () => showWindow() },
    {
      label: '在浏览器打开 OpenClaw',
      click: async () => {
        const url = await getDashboardUrl(paths());
        shell.openExternal(url);
      },
    },
    { type: 'separator' },
    {
      label: '停止网关并退出',
      click: () => { isQuitting = true; stopGateway(); app.quit(); },
    },
  ]);
  tray.setContextMenu(menu);
  tray.on('double-click', () => showWindow());
}

app.whenReady().then(() => {
  createWindow();
  createTray();
});
// 关掉所有窗口不退出（保持托盘 + 网关后台运行）；真正退出只走托盘菜单
app.on('window-all-closed', () => { /* 故意留空：不随窗口关闭而退出 */ });
app.on('before-quit', () => { isQuitting = true; stopGateway(); });

// ---------- 环境检测 ----------
function envHasKey() {
  const p = paths();
  if (!fs.existsSync(p.envFile)) return false;
  const txt = fs.readFileSync(p.envFile, 'utf8');
  for (const line of txt.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const m = s.match(/^CUSTOM_API_KEY\s*=\s*(.+)$/);
    if (m && m[1].trim().length > 0) return true;
  }
  return false;
}

// 读取 .env 里的 CUSTOM_API_KEY 实际值（无则空串）
function readEnvKey() {
  const p = paths();
  if (!fs.existsSync(p.envFile)) return '';
  const txt = fs.readFileSync(p.envFile, 'utf8');
  for (const line of txt.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const m = s.match(/^CUSTOM_API_KEY\s*=\s*(.+)$/);
    if (m && m[1].trim().length > 0) return m[1].trim();
  }
  return '';
}

// 模型是否已配置：openclaw.json 里有 provider，且 .env 里有对应 key
function modelConfigured() {
  const p = paths();
  if (!envHasKey()) return false;
  try {
    const cfg = JSON.parse(fs.readFileSync(p.configFile, 'utf8'));
    const providers = cfg?.models?.providers;
    return providers && Object.keys(providers).length > 0;
  } catch {
    return false;
  }
}

ipcMain.handle('detect', () => {
  const p = paths();
  return {
    hasRuntimeZip: fs.existsSync(p.runtimeZip),
    runtimeExtracted: fs.existsSync(p.nodeExe) && fs.existsSync(p.openclawMjs),
    modelConfigured: modelConfigured(),
    paths: { root: p.root, runtimeHome: p.runtimeHome },
  };
});

// ---------- 保存模型配置（供应商 + key）----------
// cfg = { providerId, baseUrl, apiKey, model, api }
ipcMain.handle('save-config', (_e, cfg) => {
  const p = paths();
  const providerId = String(cfg?.providerId || '').trim();
  const baseUrl = String(cfg?.baseUrl || '').trim().replace(/\/+$/, ''); // 去掉末尾斜杠，避免拼出 //chat/completions
  let apiKey = String(cfg?.apiKey || '').trim();
  const model = String(cfg?.model || '').trim();
  const api = String(cfg?.api || 'openai-completions').trim();
  if (!providerId) return { ok: false, error: '请选择供应商' };
  if (!baseUrl) return { ok: false, error: 'baseUrl 为空' };
  if (!model) return { ok: false, error: '请填写模型名' };
  // 留空且标记 __KEEP__：保持 .env 里现有 Key 不变
  if (apiKey === '__KEEP__') {
    const cur = readEnvKey();
    if (!cur) return { ok: false, error: '无已保存的 Key，请填写' };
    apiKey = cur;
  }
  if (!apiKey) return { ok: false, error: 'API Key 为空' };

  // 1) 写 .env：key 用 CUSTOM_API_KEY，供 openclaw.json 的 ${CUSTOM_API_KEY} 引用
  const envContent =
    '# OpenClaw API Key —— 由启动器配置流程写入\n' +
    `OPENAI_API_KEY=${apiKey}\n` +
    `CUSTOM_API_KEY=${apiKey}\n`;
  fs.mkdirSync(p.dataDir, { recursive: true });
  fs.writeFileSync(p.envFile, envContent, 'utf8');

  // 2) 写 openclaw.json：合并 models.providers + agents.defaults.model
  let conf = {};
  try { conf = JSON.parse(fs.readFileSync(p.configFile, 'utf8')); } catch { conf = {}; }
  conf.gateway = conf.gateway || { mode: 'local', auth: { mode: 'none' }, controlUi: { dangerouslyDisableDeviceAuth: true } };
  conf.agents = conf.agents || {};
  conf.agents.defaults = conf.agents.defaults || {};
  conf.agents.defaults.workspace = conf.agents.defaults.workspace ?? '';
  conf.agents.defaults.model = { primary: `${providerId}/${model}` };
  conf.models = {
    mode: 'merge',
    providers: {
      [providerId]: {
        baseUrl,
        apiKey: '${CUSTOM_API_KEY}',
        api,
        agentRuntime: { id: 'openclaw' },
        models: [{ id: model, name: model }],
      },
    },
  };
  fs.writeFileSync(p.configFile, JSON.stringify(conf, null, 2) + '\n', 'utf8');
  return { ok: true };
});

// 读取已保存的模型配置（用于配置页回填，item 9 记忆）
ipcMain.handle('get-config', () => {
  const p = paths();
  try {
    const conf = JSON.parse(fs.readFileSync(p.configFile, 'utf8'));
    const providers = conf?.models?.providers || {};
    const providerId = Object.keys(providers)[0];
    if (!providerId) return { configured: false };
    const prov = providers[providerId];
    const primary = conf?.agents?.defaults?.model?.primary || '';
    const model = primary.includes('/') ? primary.split('/').slice(1).join('/') : (prov.models?.[0]?.id || '');
    return {
      configured: true,
      providerId,
      baseUrl: prov.baseUrl || '',
      model,
      api: prov.api || 'openai-completions',
      hasKey: envHasKey(),
    };
  } catch {
    return { configured: false };
  }
});

// 测试模型连通性：直接按所选协议发一个最小请求，返回清晰的中文诊断。
// 让用户在「运行」前就能区分是网络/中转站不通、Key 不对、还是模型名不对。
ipcMain.handle('test-model', async (_e, cfg) => {
  let baseUrl = String(cfg?.baseUrl || '').trim().replace(/\/+$/, '');
  let apiKey = String(cfg?.apiKey || '').trim();
  const model = String(cfg?.model || '').trim();
  const api = String(cfg?.api || 'openai-completions').trim();
  if (apiKey === '__KEEP__') apiKey = readEnvKey();
  if (!baseUrl) return { ok: false, msg: 'Base URL 为空' };
  if (!apiKey) return { ok: false, msg: 'API Key 为空' };
  if (!model) return { ok: false, msg: '模型名为空' };

  let url, headers, body;
  if (api === 'anthropic-messages') {
    url = baseUrl + '/messages';
    headers = { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' };
    body = JSON.stringify({ model, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] });
  } else if (api === 'google-generative-ai') {
    url = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    headers = { 'content-type': 'application/json' };
    body = JSON.stringify({ contents: [{ parts: [{ text: 'hi' }] }] });
  } else { // openai-completions
    url = baseUrl + '/chat/completions';
    headers = { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` };
    body = JSON.stringify({ model, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] });
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const resp = await fetch(url, { method: 'POST', headers, body, signal: ctrl.signal });
    clearTimeout(timer);
    const s = resp.status;
    let txt = '';
    try { txt = (await resp.text()).slice(0, 300); } catch { /* ignore */ }
    if (s >= 200 && s < 300) return { ok: true, msg: '连接成功 ✓ 模型可用' };
    if (s === 401 || s === 403) return { ok: false, msg: `鉴权失败（HTTP ${s}）：API Key 可能无效或没有该模型权限` };
    if (s === 404) return { ok: false, msg: `找不到接口（HTTP 404）：Base URL 可能缺少 /v1，或模型名不存在。当前 Base URL：${baseUrl}` };
    if (s === 400 || s === 422) return { ok: false, msg: `请求被拒（HTTP ${s}）：模型名「${model}」可能不被中转站识别（注意不能有空格）。返回：${txt}` };
    return { ok: false, msg: `HTTP ${s}：${txt}` };
  } catch (err) {
    clearTimeout(timer);
    const aborted = /abort/i.test(err?.name || '') || /abort/i.test(err?.message || '');
    return { ok: false, msg: aborted
      ? '连接超时（20 秒无响应）：中转站不通，请检查 Base URL 与网络'
      : `连接失败：${err?.message || err}（请检查 Base URL 与网络）` };
  }
});

// 在系统默认浏览器打开链接（item 6：获取凭证）
ipcMain.handle('open-external', (_e, url) => {
  if (/^https?:\/\//.test(String(url || ''))) shell.openExternal(url);
  return { ok: true };
});

// 最小化到托盘：直接 hide，与右上角 × 完全一致（不走 window.close，
// 避免渲染层 close 触发整页重新加载）
ipcMain.handle('minimize-to-tray', () => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
  return { ok: true };
});

// 客服二维码：优先读 U 盘根目录的「客服二维码.png」(卖家可直接替换，无需重新打包)，
// 退而读打包内 assets。返回 data:URL，绕过 CSP 的本地文件限制。
ipcMain.handle('get-kefu-qr', () => {
  const p = paths();
  const candidates = [
    path.join(p.root, '客服二维码.png'),
    path.join(p.root, '客服二维码.jpg'),
    path.join(p.root, 'kefu-qr.png'),
    path.join(__dirname, 'assets', 'kefu-qr.png'),
  ];
  for (const f of candidates) {
    try {
      if (fs.existsSync(f)) {
        const ext = /\.jpe?g$/i.test(f) ? 'jpeg' : 'png';
        const b = fs.readFileSync(f);
        return { ok: true, dataUrl: `data:image/${ext};base64,${b.toString('base64')}` };
      }
    } catch { /* ignore，继续找下一个 */ }
  }
  return { ok: false };
});

// ---------- 解压 runtime.zip ----------
// 纯 Node 解 zip（central directory + inflateRaw），zip 内路径含反斜杠需转 /
function readCentralDir(buf) {
  const BS = String.fromCharCode(92);
  const entries = [];
  let p = buf.length - 22;
  while (p >= 0 && buf.readUInt32LE(p) !== 0x06054b50) p--;
  if (p < 0) throw new Error('找不到 zip 结尾记录');
  const cdOff = buf.readUInt32LE(p + 16);
  const cdCnt = buf.readUInt16LE(p + 10);
  let q = cdOff;
  for (let i = 0; i < cdCnt; i++) {
    if (buf.readUInt32LE(q) !== 0x02014b50) break;
    const nameLen = buf.readUInt16LE(q + 28);
    const extraLen = buf.readUInt16LE(q + 30);
    const commLen = buf.readUInt16LE(q + 32);
    const lho = buf.readUInt32LE(q + 42);
    const name = buf.toString('utf8', q + 46, q + 46 + nameLen).split(BS).join('/');
    entries.push({ name, lho });
    q += 46 + nameLen + extraLen + commLen;
  }
  return entries;
}

function extractEntry(buf, e) {
  const lh = e.lho;
  const nameLen = buf.readUInt16LE(lh + 26);
  const extraLen = buf.readUInt16LE(lh + 28);
  const method = buf.readUInt16LE(lh + 8);
  const compSize = buf.readUInt32LE(lh + 18);
  const start = lh + 30 + nameLen + extraLen;
  const comp = buf.subarray(start, start + compSize);
  if (method === 0) return comp;
  if (method === 8) return zlib.inflateRawSync(comp);
  throw new Error('不支持的压缩方法 ' + method);
}

ipcMain.handle('extract-runtime', async (e) => {
  const p = paths();
  try {
    if (!fs.existsSync(p.runtimeZip)) return { ok: false, error: '找不到 runtime.zip' };
    const buf = fs.readFileSync(p.runtimeZip);
    const entries = readCentralDir(buf);
    // 目标：%LOCALAPPDATA%\OpenClawLauncher\（zip 内顶层就是 runtime/...）
    const destBase = path.dirname(p.runtimeHome); // ...\OpenClawLauncher
    fs.mkdirSync(destBase, { recursive: true });
    const total = entries.length;
    let done = 0;
    for (const ent of entries) {
      const rel = ent.name;
      const outPath = path.join(destBase, rel);
      if (rel.endsWith('/')) {
        fs.mkdirSync(outPath, { recursive: true });
      } else {
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, extractEntry(buf, ent));
      }
      done++;
      if (done % 200 === 0 || done === total) {
        e.sender.send('extract-progress', { done, total });
      }
    }
    return { ok: true, total };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ---------- 网关启动 / 停止 ----------
let gatewayProc = null;

function waitForPort(port, timeoutMs = 60000) {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const sock = net.connect({ host: '127.0.0.1', port }, () => {
        sock.destroy();
        resolve(true);
      });
      sock.on('error', () => {
        sock.destroy();
        if (Date.now() - startedAt > timeoutMs) reject(new Error('网关启动超时'));
        else setTimeout(tryOnce, 500);
      });
    };
    tryOnce();
  });
}

// 跑 `dashboard --no-open` 拿带 token 的 Control UI URL
function getDashboardUrl(p) {
  return new Promise((resolve) => {
    const proc = spawn(p.nodeExe, [p.openclawMjs, 'dashboard', '--no-open'], {
      cwd: p.dataDir,
      env: openclawEnv(),
    });
    let out = '';
    proc.stdout.on('data', (d) => { out += d.toString(); });
    proc.stderr.on('data', (d) => { out += d.toString(); });
    proc.on('close', () => {
      const m = out.match(/https?:\/\/[^\s"']+/);
      resolve(m ? m[0] : `http://127.0.0.1:${GATEWAY_PORT}`);
    });
    proc.on('error', () => resolve(`http://127.0.0.1:${GATEWAY_PORT}`));
  });
}

ipcMain.handle('start-gateway', async (e) => {
  const p = paths();
  if (!fs.existsSync(p.nodeExe) || !fs.existsSync(p.openclawMjs)) {
    return { ok: false, error: '运行环境未就绪，请先准备运行环境' };
  }
  const send = (line) => e.sender.send('gateway-log', line);
  try {
    if (gatewayProc) { send('网关已在运行，复用现有进程'); }
    else {
      send(`启动网关：gateway run --port ${GATEWAY_PORT} --force`);
      gatewayProc = spawn(
        p.nodeExe,
        [p.openclawMjs, 'gateway', 'run', '--port', String(GATEWAY_PORT), '--force'],
        { cwd: p.dataDir, env: openclawEnv() }
      );
      gatewayProc.stdout.on('data', (d) => send(d.toString().trimEnd()));
      gatewayProc.stderr.on('data', (d) => send(d.toString().trimEnd()));
      gatewayProc.on('close', (code) => { send(`网关进程退出（code=${code}）`); gatewayProc = null; });
    }
    send('等待网关端口就绪...');
    await waitForPort(GATEWAY_PORT);
    send('网关已就绪，获取 Control UI 地址...');
    const url = await getDashboardUrl(p);
    send('打开浏览器：' + url);
    await shell.openExternal(url);
    return { ok: true, url };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

function stopGateway() {
  if (gatewayProc) {
    try {
      // Windows 下连子进程一起杀
      spawn('taskkill', ['/pid', String(gatewayProc.pid), '/T', '/F']);
    } catch { /* ignore */ }
    gatewayProc = null;
  }
}
ipcMain.handle('stop-gateway', () => { stopGateway(); return { ok: true }; });

// 网关是否在运行（renderer 决定按钮文案「启动/停止」）
ipcMain.handle('gateway-status', () => ({ running: gatewayProc != null }));

// ---------- 聊天平台 ----------
// 跑一条 openclaw 子命令，返回 { ok, out }
function runOpenclaw(args, timeoutMs = 60000) {
  const p = paths();
  return new Promise((resolve) => {
    const proc = spawn(p.nodeExe, [p.openclawMjs, ...args], {
      cwd: p.dataDir,
      env: openclawEnv(),
    });
    let out = '';
    const t = setTimeout(() => { try { proc.kill(); } catch {} resolve({ ok: false, out: out + '\n[超时]' }); }, timeoutMs);
    proc.stdout.on('data', (d) => { out += d.toString(); });
    proc.stderr.on('data', (d) => { out += d.toString(); });
    proc.on('close', (code) => { clearTimeout(t); resolve({ ok: code === 0, code, out }); });
    proc.on('error', (err) => { clearTimeout(t); resolve({ ok: false, out: err.message }); });
  });
}

const stripAnsi = (s) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
// 二维码块用的半角块字符（上半/下半/全块）
const QR_BLOCK_RE = /[▀▄█]/;

// 微信插件已随盘内置（data/npm/projects/...），无需每次联网下载安装。
// 出二维码靠 `channels login --channel openclaw-weixin`，跑一次返回结果。
// 返回 { ok, out, qrSent, needInstall }
const WX_LOGIN_TIMEOUT_MS = 300000; // 二维码有效窗口 = 登录进程超时（5 分钟）
function weixinLogin(e, p, send) {
  const ch = 'weixin';
  return new Promise((resolve) => {
    const proc = spawn(p.nodeExe,
      [p.openclawMjs, 'channels', 'login', '--channel', 'openclaw-weixin', '--verbose'],
      { cwd: p.dataDir, env: openclawEnv() });
    let buf = '';
    let qrSent = false;
    const t = setTimeout(() => { try { proc.kill(); } catch {} resolve({ ok: false, out: buf + '\n[扫码超时]', qrSent }); }, WX_LOGIN_TIMEOUT_MS);
    const finish = (r) => { clearTimeout(t); resolve(r); };
    const onData = (d) => {
      const clean = stripAnsi(d.toString()).replace(/\r/g, '\n');
      buf += clean;
      // 插件缺失时 openclaw 会弹「Install Weixin plugin? / Skip for now」交互框或报 Unsupported，
      // 非交互下会一直卡住；检测到立刻杀掉，转去兜底安装。
      if (!qrSent && /Install Weixin plugin|Skip for now|Unsupported channel|not installed|未安装/i.test(buf)) {
        try { proc.kill(); } catch {}
        return finish({ ok: false, needInstall: true, out: buf, qrSent });
      }
      // 出现回退链接时，把二维码 ASCII + 链接一次性推给界面
      if (!qrSent) {
        const url = buf.match(/https:\/\/liteapp\.weixin\.qq\.com\/\S+/);
        if (url) {
          const lines = buf.split('\n').filter((ln) => QR_BLOCK_RE.test(ln));
          if (lines.length >= 5) {
            qrSent = true;
            send('二维码已生成，请用手机微信扫码登录。');
            const payload = { channel: ch, text: lines.join('\n'), url: url[0], ttlSec: Math.floor(WX_LOGIN_TIMEOUT_MS / 1000) };
            // 用登录链接重新生成清晰二维码图片（比 ASCII 更易扫）；失败则回退 ASCII
            if (QRCode) {
              QRCode.toDataURL(url[0], { width: 280, margin: 2, errorCorrectionLevel: 'M' })
                .then((img) => e.sender.send('channel-qr-ascii', { ...payload, img }))
                .catch(() => e.sender.send('channel-qr-ascii', payload));
            } else {
              e.sender.send('channel-qr-ascii', payload);
            }
          }
        }
      }
      // 关键状态行透传（剔除二维码块与进度噪音）
      clean.split('\n').forEach((ln) => {
        const s = ln.trim();
        if (s && !QR_BLOCK_RE.test(ln) && !/Preparing/.test(ln)) send(s);
      });
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('close', (code) => finish({ ok: code === 0, code, out: buf, qrSent }));
    proc.on('error', (err) => finish({ ok: false, out: err.message, qrSent }));
  });
}

async function addWeixin(e, p, send) {
  // 插件随盘内置，通常直接登录即可出二维码（无需联网、无需安装确认）
  send('正在生成微信登录二维码…');
  let res = await weixinLogin(e, p, send);

  // 兜底：内置插件意外缺失（如被清理）时，非交互联网安装一次再重试
  if (res.needInstall && !res.qrSent) {
    send('未检测到内置微信插件，正在联网安装（仅此一次，请耐心等待）…');
    await new Promise((resolve) => {
      const proc = spawn(p.nodeExe,
        [p.openclawMjs, 'plugins', 'install', '@tencent-weixin/openclaw-weixin@2.4.3', '--pin'],
        { cwd: p.dataDir, env: openclawEnv() });
      const t = setTimeout(() => { try { proc.kill(); } catch {} resolve(); }, 180000);
      proc.on('close', () => { clearTimeout(t); resolve(); });
      proc.on('error', () => { clearTimeout(t); resolve(); });
    });
    send('插件安装完成，正在生成二维码…');
    res = await weixinLogin(e, p, send);
  }

  if (!res.ok) {
    const err = res.qrSent
      ? '二维码已显示，但未在限定时间内完成扫码，请重试'
      : (res.out || '连接失败');
    return { ok: false, error: err, out: res.out };
  }

  // 关键：把微信插件在配置里显式启用。否则网关只是「临时 auto-enable」，
  // 渠道会「显示 OK 但未连接」，手机端表现为「暂无法连接 OpenClaw」、发消息不回复。
  // 见插件 README：plugins.entries.openclaw-weixin.enabled=true + gateway restart。
  try {
    const conf = JSON.parse(fs.readFileSync(p.configFile, 'utf8'));
    conf.plugins = conf.plugins || {};
    conf.plugins.entries = conf.plugins.entries || {};
    conf.plugins.entries['openclaw-weixin'] = { enabled: true };
    fs.writeFileSync(p.configFile, JSON.stringify(conf, null, 2) + '\n', 'utf8');
    send('已启用微信渠道，正在重启网关使其生效…');
  } catch (err) {
    send('写入微信渠道配置失败：' + err.message);
  }

  // 重启网关以加载/连接微信渠道（插件要求）
  if (gatewayProc) await runOpenclaw(['gateway', 'restart'], 60000).catch(() => {});
  send('微信已连接，保持网关运行即可在微信里收发消息。');
  return { ok: true, out: res.out };
}

// 连接频道：channels add --channel <id> --token <payload>
// 微信走插件安装 + 扫码，需流式把输出（含二维码）实时发给界面
ipcMain.handle('add-channel', async (e, { channel, payload }) => {
  const ch = String(channel || '').trim();
  const tok = String(payload || '').trim();
  if (!ch) return { ok: false, error: '缺少频道类型' };

  const p = paths();
  const send = (line) => e.sender.send('channel-log', { channel: ch, line });

  if (ch === 'weixin') return addWeixin(e, p, send);

  if (!tok) return { ok: false, error: '请填写凭证' };

  const args = ['channels', 'add', '--channel', ch, '--token', tok];

  // 流式执行，便于把配对信息实时显示
  const res = await new Promise((resolve) => {
    const proc = spawn(p.nodeExe, args, { cwd: p.dataDir, env: openclawEnv() });
    let out = '';
    const t = setTimeout(() => { try { proc.kill(); } catch {} resolve({ ok: false, out: out + '\n[超时]' }); }, 120000);
    const onData = (d) => {
      const s = stripAnsi(d.toString());
      out += s;
      s.split(/\r?\n/).forEach((ln) => { if (ln.trim()) send(ln.trim()); });
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('close', (code) => { clearTimeout(t); resolve({ ok: code === 0, code, out }); });
    proc.on('error', (err) => { clearTimeout(t); resolve({ ok: false, out: err.message }); });
  });

  if (!res.ok) return { ok: false, error: res.out || '连接失败', out: res.out };
  if (gatewayProc) await runOpenclaw(['gateway', 'restart'], 60000).catch(() => {});
  return { ok: true, out: res.out };
});

// 列出已配置频道（文本）
ipcMain.handle('list-channels', async () => {
  const res = await runOpenclaw(['channels', 'list'], 30000);
  return { ok: res.ok, out: res.out };
});

// 读取已配置频道 id 列表（用于卡片回显「已连接」，item 9 记忆）
ipcMain.handle('get-channels', () => {
  const p = paths();
  try {
    const conf = JSON.parse(fs.readFileSync(p.configFile, 'utf8'));
    const chs = conf?.channels || {};
    const configured = Object.keys(chs).filter((k) => chs[k] && chs[k].enabled !== false);
    return { configured };
  } catch {
    return { configured: [] };
  }
});
