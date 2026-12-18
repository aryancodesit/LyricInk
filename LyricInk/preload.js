const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('lyricsAPI', {
  onState: cb => ipcRenderer.on('state', (_e, s) => cb(s)),
  onSettings: cb => ipcRenderer.on('settings', (_e, s) => cb(s))
});
