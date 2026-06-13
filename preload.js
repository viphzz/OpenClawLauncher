const { contextBridge, ipcRenderer } = require('electron');

// 通过白名单 IPC 暴露给渲染层，渲染层不直接碰 Node API
contextBridge.exposeInMainWorld('launcher', {
  // 环境检测：返回 { hasRuntimeZip, runtimeExtracted, modelConfigured, paths }
  detect: () => ipcRenderer.invoke('detect'),

  // 解压 runtime.zip 到本机，progress 回调收 { done, total }
  extractRuntime: () => ipcRenderer.invoke('extract-runtime'),
  onExtractProgress: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('extract-progress', handler);
    return () => ipcRenderer.removeListener('extract-progress', handler);
  },

  // 保存模型配置（供应商 + key）到 openclaw.json + .env
  saveConfig: (cfg) => ipcRenderer.invoke('save-config', cfg),
  // 读取已保存的模型配置（配置页回填）
  getConfig: () => ipcRenderer.invoke('get-config'),
  // 测试模型连通性（返回 { ok, msg }）
  testModel: (cfg) => ipcRenderer.invoke('test-model', cfg),
  // 在系统默认浏览器打开链接
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  // 最小化到托盘（与右上角 × 一致：仅隐藏，不重新加载）
  minimizeToTray: () => ipcRenderer.invoke('minimize-to-tray'),
  // 取客服二维码（data:URL，无则 {ok:false}）
  getKefuQr: () => ipcRenderer.invoke('get-kefu-qr'),

  // 启动网关并打开浏览器；onLog 收 stdout/stderr 行
  startGateway: () => ipcRenderer.invoke('start-gateway'),
  onGatewayLog: (cb) => {
    const handler = (_e, line) => cb(line);
    ipcRenderer.on('gateway-log', handler);
    return () => ipcRenderer.removeListener('gateway-log', handler);
  },
  stopGateway: () => ipcRenderer.invoke('stop-gateway'),
  getGatewayStatus: () => ipcRenderer.invoke('gateway-status'),

  // 聊天平台
  addChannel: (channel, payload) => ipcRenderer.invoke('add-channel', { channel, payload }),
  listChannels: () => ipcRenderer.invoke('list-channels'),
  getChannels: () => ipcRenderer.invoke('get-channels'),
  onChannelLog: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('channel-log', handler);
    return () => ipcRenderer.removeListener('channel-log', handler);
  },
  onChannelQr: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('channel-qr', handler);
    return () => ipcRenderer.removeListener('channel-qr', handler);
  },
  // 微信扫码：ASCII 二维码 + 备用链接
  onChannelQrAscii: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('channel-qr-ascii', handler);
    return () => ipcRenderer.removeListener('channel-qr-ascii', handler);
  },
});
