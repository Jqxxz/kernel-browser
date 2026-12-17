// Bridge for the browser UI (tabs, address bar, panels)
const { contextBridge, ipcRenderer } = require('electron');
const CHANNELS = ['tabs', 'settings', 'bookmarks', 'download', 'downloads-reset', 'toggle-panel', 'focus-address', 'find-open',
  'find-result', 'fullscreen', 'window-fullscreen', 'media-changed', 'toast', 'customize', 'ytdlp-progress'];
contextBridge.exposeInMainWorld('kern', {
  call: (action, ...args) => ipcRenderer.invoke('ui', action, ...args),
  on: (channel, fn) => { if (CHANNELS.includes(channel)) ipcRenderer.on(channel, (_e, data) => fn(data)); },
});
