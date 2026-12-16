// Brücke für das schwebende Fenster unter der Adressleiste (Vorschläge, Tab-Suche)
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('kern', {
  call: (action, ...args) => ipcRenderer.invoke('popup', action, ...args),
  on: (fn) => ipcRenderer.on('popup-data', (_e, data) => fn(data)),
});
