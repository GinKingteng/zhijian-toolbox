const { contextBridge, ipcRenderer, webUtils } = require('electron');

const invoke = (action, payload) => ipcRenderer.invoke('zhijian:invoke', action, payload || {});

contextBridge.exposeInMainWorld('zhijian', {
  invoke,
  pathForFile(file) {
    try { return webUtils.getPathForFile(file); } catch { return ''; }
  },
  onProgress(cb) {
    const handler = (_e, info) => { try { cb(info); } catch {} };
    ipcRenderer.on('zhijian:progress', handler);
    return () => ipcRenderer.removeListener('zhijian:progress', handler);
  },
  onPasteClipboard(cb) {
    const handler = () => { try { cb(); } catch {} };
    ipcRenderer.on('zhijian:paste-clipboard', handler);
    return () => ipcRenderer.removeListener('zhijian:paste-clipboard', handler);
  },
});
