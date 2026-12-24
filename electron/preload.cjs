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
  onComponentProgress(cb) {
    const handler = (_e, info) => { try { cb(info); } catch {} };
    ipcRenderer.on('zhijian:component-progress', handler);
    return () => ipcRenderer.removeListener('zhijian:component-progress', handler);
  },
  onPasteClipboard(cb) {
    const handler = () => { try { cb(); } catch {} };
    ipcRenderer.on('zhijian:paste-clipboard', handler);
    return () => ipcRenderer.removeListener('zhijian:paste-clipboard', handler);
  },
  // 让渲染层（如“粘贴”按钮）主动请求主进程把剪贴板内容转成输入文件；结果走 onPasteClipboard 回调。
  sendPaste() {
    try { ipcRenderer.send('zhijian:request-paste'); } catch {}
  },
});
