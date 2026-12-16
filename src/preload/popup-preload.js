// Bridge for the floating window under the address bar (suggestions, tab search)
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('kern', {
  call: (action, ...args) => ipcRenderer.invoke('popup', action, ...args),
  on: (fn) => ipcRenderer.on('popup-data', (_e, data) => fn(data)),
});
