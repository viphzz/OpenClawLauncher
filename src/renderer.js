'use strict';

const STEPS = ['detect', 'config', 'run'];
const state = {
  step: 0,
  detected: null,
  configSaved: false,
  gatewayRunning: false,
  autoJumped: false,
};

const $ = (sel) => document.querySelector(sel);
const navItems = document.querySelectorAll('#stepNav li');
const sections = document.querySelectorAll('.step');
const btnBack = $('#btnBack');
const btnNext = $('#btnNext');

// 供应商预设（无默认、用户必选）。api: 模型协议类型
const PROVIDERS = {
  deepseek:  { label: 'DeepSeek',      baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', api: 'openai-completions', link: 'https://platform.deepseek.com/' },
  moonshot:  { label: '月之暗面 Kimi', baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-128k', api: 'openai-completions', link: 'https://platform.moonshot.cn/' },
  qwen:      { label: '通义千问 Qwen', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus', api: 'openai-completions', link: 'https://dashscope.console.aliyun.com/' },
  zhipu:     { label: '智谱 GLM',      baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-plus', api: 'openai-completions', link: 'https://open.bigmodel.cn/' },
  hunyuan:   { label: '腾讯混元',      baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1', model: 'hunyuan-turbo', api: 'openai-completions', link: 'https://cloud.tencent.com/product/hunyuan' },
  doubao:    { label: '豆包',          baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-pro-32k', api: 'openai-completions', link: 'https://www.volcengine.com/product/doubao' },
  claude:    { label: 'Claude',        baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-4-6', api: 'anthropic-messages', link: 'https://console.anthropic.com/' },
  openai:    { label: 'OpenAI',        baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o', api: 'openai-completions', link: 'https://platform.openai.com/' },
  gemini:    { label: 'Gemini',        baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.0-flash', api: 'google-generative-ai', link: 'https://ai.google.dev/' },
  custom:    { label: '自定义',        baseUrl: '', model: '', api: 'openai-completions', link: '' },
};

// 聊天平台预设（按用户指定顺序：微信、QQ、飞书、Telegram、Discord）
const CHANNELS = [
  { id: 'weixin', name: '微信', fields: [], link: '', note: '点击上方按钮会生成二维码，用手机微信扫码登录即可。' },
  { id: 'qqbot', name: 'QQ 机器人', fields: [{ key: 'appid', label: 'App ID', ph: '' }, { key: 'secret', label: 'App Secret', ph: '' }], link: 'https://q.qq.com', note: '需在 QQ 机器人平台注册应用，获取 AppID 与 AppSecret。' },
  { id: 'feishu', name: '飞书 Feishu', fields: [{ key: 'appid', label: 'App ID', ph: 'cli_xxx' }, { key: 'secret', label: 'App Secret', ph: '' }], link: 'https://open.feishu.cn/app', note: '需在飞书开放平台开启消息相关权限。' },
  { id: 'telegram', name: 'Telegram', fields: [{ key: 'token', label: 'Bot Token', ph: 'BotFather 给的 123456:ABC...' }], link: 'https://t.me/BotFather', note: '连接后首次发消息可能需要在日志里用配对码确认。' },
  { id: 'discord', name: 'Discord', fields: [{ key: 'token', label: 'Bot Token', ph: '' }], link: 'https://discord.com/developers/applications', note: '在 Developer Portal 创建 Bot 获取 Token。' },
];

// ---------- 步骤切换 ----------
function render() {
  sections.forEach((s) => { s.hidden = Number(s.dataset.step) !== state.step; });
  navItems.forEach((li) => {
    const n = Number(li.dataset.step);
    li.classList.toggle('active', n === state.step);
    li.classList.toggle('done', n < state.step);
  });
  btnBack.disabled = state.step === 0;
  updateNextButton();
}

function updateNextButton() {
  switch (STEPS[state.step]) {
    case 'detect':
      btnNext.textContent = '下一步 →';
      btnNext.disabled = !(state.detected?.runtimeExtracted);
      break;
    case 'config':
      btnNext.textContent = '下一步 →';
      btnNext.disabled = !(state.detected?.modelConfigured || state.configSaved);
      break;
    case 'run':
      // 运行页不需要「下一步/完成」——主操作是启动/停止；这里改成「最小化到托盘」
      btnNext.textContent = '最小化到托盘';
      btnNext.disabled = false;
      break;
  }
}

btnBack.addEventListener('click', () => {
  if (state.step > 0) { state.step--; onEnterStep(); render(); }
});

btnNext.addEventListener('click', () => {
  // 运行页：最小化到托盘 = 直接隐藏窗口，与右上角 × 一致，重开不重载
  if (STEPS[state.step] === 'run') { window.launcher.minimizeToTray(); return; }
  if (btnNext.disabled) return;
  state.step++;
  onEnterStep();
  render();
});

function onEnterStep() {
  const name = STEPS[state.step];
  if (name === 'detect') runDetect();
  if (name === 'config') refreshConfigState();
  if (name === 'run') enterRunStep();
}

// ---------- 步骤 0：环境检测（含自动解压 + 自动跳转）----------
async function runDetect() {
  const setChk = (id, cls, text) => { const el = $(id); el.className = cls; el.textContent = text; };
  setChk('#chk-zip', 'pending', '检查 runtime.zip…');
  setChk('#chk-runtime', 'pending', '检查本机运行环境…');
  setChk('#chk-model', 'pending', '检查模型配置…');

  const d = await window.launcher.detect();
  state.detected = d;

  setChk('#chk-zip', d.hasRuntimeZip ? 'ok' : 'bad',
    d.hasRuntimeZip ? 'runtime.zip 已就位' : '未找到 runtime.zip（请确认与启动器同目录）');

  if (!d.hasRuntimeZip) {
    $('#detectHint').textContent = '缺少 runtime.zip，无法继续。请把它和启动器放在同一目录。';
    setChk('#chk-runtime', 'bad', '无法检测：缺 runtime.zip');
    setChk('#chk-model', 'pending', '—');
    btnNext.disabled = true;
    return;
  }

  // runtime 未解压 → 本页内联自动解压
  if (!d.runtimeExtracted) {
    setChk('#chk-runtime', 'pending', '本机运行环境未就绪，正在自动准备…');
    const ok = await autoExtract();
    if (!ok) { btnNext.disabled = true; return; }
    state.detected.runtimeExtracted = true;
  }
  setChk('#chk-runtime', 'ok', '本机运行环境已就绪');

  setChk('#chk-model', d.modelConfigured ? 'ok' : 'bad',
    d.modelConfigured ? '模型已配置' : '模型未配置（下一步填写）');

  updateNextButton();

  // 自动跳转：runtime 就绪 + 模型已配置 → 直接进运行页
  if (state.detected.runtimeExtracted && d.modelConfigured && !state.autoJumped) {
    state.autoJumped = true;
    $('#detectHint').textContent = '环境与配置就绪，正在进入运行页…';
    setTimeout(() => { state.step = 2; onEnterStep(); render(); }, 700);
  }
}

function autoExtract() {
  return new Promise(async (resolve) => {
    $('#extractWrap').hidden = false;
    $('#extractText').textContent = '解压运行环境中…';
    const off = window.launcher.onExtractProgress(({ done, total }) => {
      const pct = Math.round((done / total) * 100);
      $('#extractBar').style.width = pct + '%';
      $('#extractText').textContent = `解压中 ${done}/${total}（${pct}%）`;
    });
    const res = await window.launcher.extractRuntime();
    off();
    if (res.ok) {
      $('#extractBar').style.width = '100%';
      $('#extractText').textContent = '运行环境准备完成 ✓';
      resolve(true);
    } else {
      $('#extractText').textContent = '解压失败：' + res.error;
      resolve(false);
    }
  });
}

// ---------- 步骤 1：配置模型（多供应商）----------
let configPrefilled = false;

async function refreshConfigState() {
  const configured = state.detected?.modelConfigured || state.configSaved;
  $('#configState').textContent = configured
    ? '当前状态：已配置 ✓（可重新选择以更改模型供应商，不填则保持默认）'
    : '当前状态：未配置，请选择供应商并填写 API Key';
  // item 9：回填已保存的配置（仅首次进入时拉取一次）
  if (!configPrefilled) {
    configPrefilled = true;
    const c = await window.launcher.getConfig();
    if (c.configured) {
      $('#provider').value = PROVIDERS[c.providerId] ? c.providerId : 'custom';
      $('#baseUrl').value = c.baseUrl || '';
      $('#model').value = c.model || '';
      applyProviderLink($('#provider').value);
      if (c.hasKey) $('#apiKey').placeholder = '已保存，留空则保持原 Key 不变';
    }
  }
}

function applyProviderLink(id) {
  const preset = PROVIDERS[id];
  $('#providerLink').innerHTML = preset && preset.link
    ? `获取 API Key：<a href="#" data-url="${preset.link}" class="ext-link">${preset.link}</a>`
    : '';
}

$('#provider').addEventListener('change', (e) => {
  const id = e.target.value;
  const preset = PROVIDERS[id];
  if (!preset) { $('#baseUrl').value = ''; $('#model').value = ''; $('#providerLink').textContent = ''; return; }
  $('#baseUrl').value = preset.baseUrl;
  $('#model').value = preset.model;
  applyProviderLink(id);
});

$('#showKey').addEventListener('change', (e) => {
  $('#apiKey').type = e.target.checked ? 'text' : 'password';
});

$('#btnSaveKey').addEventListener('click', async () => {
  const providerId = $('#provider').value;
  const baseUrl = $('#baseUrl').value.trim();
  const model = $('#model').value.trim();
  let apiKey = $('#apiKey').value.trim();
  if (!providerId) { $('#saveResult').textContent = '请先选择供应商'; return; }
  if (!baseUrl) { $('#saveResult').textContent = '请填写 Base URL'; return; }
  if (!model) { $('#saveResult').textContent = '请填写模型名'; return; }
  // item 2/9：已配置时留空 Key = 保持原 Key 不变
  if (!apiKey) {
    const c = await window.launcher.getConfig();
    if (!(c.configured && c.hasKey)) { $('#saveResult').textContent = '请填写 API Key'; return; }
    apiKey = '__KEEP__';
  }
  const api = PROVIDERS[providerId]?.api || 'openai-completions';
  const res = await window.launcher.saveConfig({ providerId, baseUrl, apiKey, model, api });
  if (res.ok) {
    state.configSaved = true;
    if (state.detected) state.detected.modelConfigured = true;
    $('#saveResult').textContent = '已保存配置 ✓';
    refreshConfigState();
  } else {
    $('#saveResult').textContent = '保存失败：' + res.error;
  }
  updateNextButton();
});

$('#btnTestConn').addEventListener('click', async () => {
  const providerId = $('#provider').value;
  const baseUrl = $('#baseUrl').value.trim();
  const model = $('#model').value.trim();
  let apiKey = $('#apiKey').value.trim();
  const result = $('#saveResult');
  if (!providerId) { result.textContent = '请先选择供应商'; return; }
  if (!baseUrl) { result.textContent = '请填写 Base URL'; return; }
  if (!model) { result.textContent = '请填写模型名'; return; }
  if (!apiKey) {
    const c = await window.launcher.getConfig();
    if (!(c.configured && c.hasKey)) { result.textContent = '请填写 API Key 再测试'; return; }
    apiKey = '__KEEP__'; // 用已保存的 Key 测试
  }
  const api = PROVIDERS[providerId]?.api || 'openai-completions';
  const btn = $('#btnTestConn');
  btn.disabled = true;
  result.textContent = '正在测试连接…（最多 20 秒）';
  const r = await window.launcher.testModel({ baseUrl, apiKey, model, api });
  result.textContent = (r.ok ? '✅ ' : '❌ ') + r.msg;
  btn.disabled = false;
});

// ---------- 步骤 2：运行 + 聊天平台 ----------
let gwLogBound = false;

async function enterRunStep() {
  const st = await window.launcher.getGatewayStatus();
  state.gatewayRunning = st.running;
  updateLaunchButton();
  renderChannels();
}

function updateLaunchButton() {
  const btn = $('#btnLaunch');
  if (state.gatewayRunning) {
    btn.textContent = '停止网关';
    btn.classList.add('danger');
    $('#btnOpenBrowser').hidden = false;
  } else {
    btn.textContent = '启动 OpenClaw';
    btn.classList.remove('danger');
    $('#btnOpenBrowser').hidden = true;
  }
  // 频道连接需要网关在跑
  document.querySelectorAll('.ch-connect').forEach((b) => { b.disabled = !state.gatewayRunning; });
  // 微信按钮：网关未启动时提示「请先启动 OpenClaw」
  const wx = document.querySelector('.ch-connect[data-id="weixin"]');
  if (wx) wx.textContent = state.gatewayRunning ? '扫码登录微信' : '请先启动 OpenClaw';
}

$('#btnLaunch').addEventListener('click', async () => {
  const btn = $('#btnLaunch');
  const log = $('#launchLog');
  if (state.gatewayRunning) {
    btn.disabled = true;
    await window.launcher.stopGateway();
    state.gatewayRunning = false;
    log.textContent += '\n网关已停止。\n';
    btn.disabled = false;
    updateLaunchButton();
    return;
  }
  btn.disabled = true;
  btn.textContent = '启动中…';
  log.textContent = '正在启动网关，首次启动需要一段时间（可能 30 秒以上），请耐心等待，不要重复点击…\n';
  if (!gwLogBound) {
    window.launcher.onGatewayLog((line) => {
      log.textContent += line + '\n';
      log.scrollTop = log.scrollHeight;
      if (/网关进程退出/.test(line)) { state.gatewayRunning = false; updateLaunchButton(); }
    });
    gwLogBound = true;
  }
  const res = await window.launcher.startGateway();
  if (res.ok) {
    state.gatewayRunning = true;
    log.textContent += '\n✅ 已在浏览器打开 OpenClaw。\n';
  } else {
    log.textContent += '\n❌ 启动失败：' + res.error + '\n';
  }
  btn.disabled = false;
  updateLaunchButton();
});

$('#btnOpenBrowser').addEventListener('click', () => {
  // 复用启动逻辑里已起的网关，直接再开一次浏览器
  window.launcher.startGateway();
});

// ---------- 聊天平台卡片 ----------
let channelLogBound = false;

// 微信二维码倒计时（刷新时间 + 过期提示）
let wxQrTimer = null;
const pad2 = (n) => String(n).padStart(2, '0');
const fmtClock = (d) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
function clearWxQrTimer() { if (wxQrTimer) { clearInterval(wxQrTimer); wxQrTimer = null; } }
function startWxQrCountdown(qr, ttlSec) {
  clearWxQrTimer();
  const genAt = Date.now();
  const meta = qr.querySelector('.qr-meta');
  const cd = qr.querySelector('.qr-countdown');
  const code = qr.querySelector('.wx-qr, .qr-ascii');
  const tick = () => {
    const left = ttlSec - Math.floor((Date.now() - genAt) / 1000);
    if (left <= 0) {
      clearWxQrTimer();
      if (meta) { meta.classList.add('expired'); meta.innerHTML = '⚠ 二维码已过期，请点击上方「扫码登录微信」重新获取'; }
      if (code) code.classList.add('qr-expired');
      return;
    }
    if (cd) cd.textContent = `${Math.floor(left / 60)}:${pad2(left % 60)} 后过期`;
  };
  tick();
  wxQrTimer = setInterval(tick, 1000);
}

async function renderChannels() {
  const wrap = $('#channels');
  if (wrap.dataset.built) { await markConnectedChannels(); updateLaunchButton(); return; }
  wrap.dataset.built = '1';

  // 绑定频道日志/二维码（item 6：微信二维码在面板显示）
  if (!channelLogBound) {
    channelLogBound = true;
    window.launcher.onChannelLog(({ channel, line }) => {
      const log = $('#launchLog');
      log.textContent += `[${channel}] ${line}\n`;
      log.scrollTop = log.scrollHeight;
    });
    window.launcher.onChannelQr(({ channel, url }) => {
      const card = wrap.querySelector(`.ch-card[data-id="${channel}"]`);
      if (!card) return;
      const qr = card.querySelector('.ch-qr');
      qr.hidden = false;
      qr.innerHTML = `<img src="${url}" alt="二维码" /><div class="hint">用手机扫码登录</div>`;
    });
    // 微信：二维码图片（优先）/ ASCII（回退）+ 生成时间 / 过期倒计时 + 备用链接（item 3）
    window.launcher.onChannelQrAscii(({ channel, text, url, img, ttlSec }) => {
      const card = wrap.querySelector(`.ch-card[data-id="${channel}"]`);
      if (!card) return;
      const esc = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
      const qr = card.querySelector('.ch-qr');
      qr.hidden = false;
      const codeHtml = img
        ? `<img src="${img}" alt="微信二维码" class="wx-qr" />`
        : `<pre class="qr-ascii">${esc(text || '')}</pre>`;
      qr.innerHTML =
        codeHtml +
        `<div class="hint">用手机微信「扫一扫」上方二维码登录</div>` +
        `<div class="hint qr-meta">二维码生成于 ${fmtClock(new Date())} · <span class="qr-countdown"></span></div>` +
        (url ? `<div class="hint">扫码异常？<a href="#" class="ext-link" data-url="${url}">点此打开备用链接</a></div>` : '');
      startWxQrCountdown(qr, Number(ttlSec) > 0 ? Number(ttlSec) : 300);
    });
  }

  for (const ch of CHANNELS) {
    const card = document.createElement('div');
    card.className = 'ch-card';
    card.dataset.id = ch.id;
    const fieldsHtml = ch.fields.map((f) =>
      `<input class="ch-field" data-key="${f.key}" type="text" placeholder="${f.label}${f.ph ? '：' + f.ph : ''}" />`
    ).join('');
    const linkHtml = ch.link ? `<a href="#" class="ext-link" data-url="${ch.link}">获取凭证 ↗</a>` : '';
    card.innerHTML = `
      <div class="ch-head"><b>${ch.name}</b> ${linkHtml}</div>
      <div class="ch-fields">${fieldsHtml || '<span class="hint">扫码登录</span>'}</div>
      <div class="ch-row">
        <button class="ch-connect" data-id="${ch.id}">${ch.id === 'weixin' ? '扫码登录微信' : '连接'}</button>
        <span class="ch-status hint"></span>
      </div>
      <div class="ch-qr" hidden></div>
      <div class="hint ch-note">${ch.note}</div>`;
    wrap.appendChild(card);

    const btn = card.querySelector('.ch-connect');
    const status = card.querySelector('.ch-status');
    btn.addEventListener('click', async () => {
      const fields = {};
      card.querySelectorAll('.ch-field').forEach((i) => { fields[i.dataset.key] = i.value.trim(); });
      let payload = '';
      if (ch.id === 'feishu' || ch.id === 'qqbot') {
        if (!fields.appid || !fields.secret) { status.textContent = '请填写 App ID 和 Secret'; return; }
        payload = `${fields.appid}:${fields.secret}`;
      } else if (ch.id === 'weixin') {
        payload = '';
      } else {
        if (!fields.token) { status.textContent = '请填写 Token'; return; }
        payload = fields.token;
      }
      btn.disabled = true;
      status.textContent = ch.id === 'weixin' ? '正在准备二维码…' : '连接中…';
      const res = await window.launcher.addChannel(ch.id, payload);
      if (res.ok) {
        status.textContent = '已连接 ✓';
        if (ch.id === 'weixin') {
          clearWxQrTimer();
          const qr = card.querySelector('.ch-qr');
          if (qr) qr.innerHTML = '<div class="hint">✓ 已扫码登录微信</div>';
        }
      } else {
        status.textContent = '连接失败';
        $('#launchLog').textContent += `\n[${ch.name}] 连接失败：\n` + (res.error || '');
      }
      $('#launchLog').scrollTop = $('#launchLog').scrollHeight;
      btn.disabled = false;
    });
  }

  // 凭证链接用系统浏览器打开（item 6）
  wrap.addEventListener('click', (e) => {
    const a = e.target.closest('.ext-link');
    if (a) { e.preventDefault(); window.launcher.openExternal(a.dataset.url); }
  });

  await markConnectedChannels();
  updateLaunchButton();
}

// item 9：已配置的频道显示「已连接」
async function markConnectedChannels() {
  const r = await window.launcher.getChannels();
  const set = new Set(r.configured || []);
  // openclaw.json 里的频道 key 可能是 telegram/feishu/qqbot/discord/weixin
  for (const ch of CHANNELS) {
    const card = $(`#channels .ch-card[data-id="${ch.id}"]`);
    if (!card) continue;
    const connected = set.has(ch.id) || (ch.id === 'qqbot' && set.has('qq'));
    if (connected) {
      const status = card.querySelector('.ch-status');
      if (status) status.textContent = '已连接 ✓（已保存）';
    }
  }
}

// 配置页的「获取 API Key」链接用系统浏览器打开（item 6）
$('#providerLink').addEventListener('click', (e) => {
  const a = e.target.closest('.ext-link');
  if (a) { e.preventDefault(); window.launcher.openExternal(a.dataset.url); }
});

// ---------- 联系客服弹窗（item 5）----------
const kefuModal = $('#kefuModal');
$('#btnContact').addEventListener('click', async (e) => {
  e.preventDefault();
  const body = $('#kefuBody');
  body.innerHTML = '<p class="hint">加载中…</p>';
  kefuModal.hidden = false;
  const r = await window.launcher.getKefuQr();
  if (r && r.ok && r.dataUrl) {
    body.innerHTML = `<img src="${r.dataUrl}" alt="客服二维码" class="kefu-qr" /><p class="hint">用微信「扫一扫」添加客服，我们会尽快帮你解决～</p>`;
  } else {
    body.innerHTML = '<p class="hint">客服二维码尚未配置。<br>请将客服微信二维码图片命名为 <b>客服二维码.png</b>，放到 U 盘根目录（与 OpenClawLauncher.exe 同一层）即可自动显示。</p>';
  }
});
$('#kefuClose').addEventListener('click', () => { kefuModal.hidden = true; });
kefuModal.addEventListener('click', (e) => { if (e.target === kefuModal) kefuModal.hidden = true; });

// 启动即检测
runDetect();
render();
