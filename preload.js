const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('usageAPI', {
  onData: cb => ipcRenderer.on('usage-data', (_e, data) => cb(data)),
  refresh: () => ipcRenderer.invoke('refresh'),
  getSettings: () => ipcRenderer.invoke('get-settings'),
  setSettings: patch => ipcRenderer.invoke('set-settings', patch),
  minimize: () => ipcRenderer.send('minimize-window'),
  hide: () => ipcRenderer.send('hide-window')
});
