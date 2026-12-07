'use strict';
/**
 * The only bridge between the sandboxed UI and the main process.
 * The renderer gets a small, explicit API - never ipcRenderer itself, never Node.
 */
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);
const subscribe = (channel, cb) => {
  const handler = (_event, payload) => cb(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};

contextBridge.exposeInMainWorld('sc', {
  info: () => invoke('app:info'),
  pickSources: (kind) => invoke('dialog:sources', kind === 'folder' ? 'folder' : 'files'),
  pickDest: () => invoke('dialog:dest'),
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return '';
    }
  },
  start: (job) => invoke('job:start', job),
  control: (action) => invoke('job:control', action),
  updateSettings: (partial) => invoke('settings:update', partial),
  openDest: () => invoke('shell:openDest'),
  win: {
    minimize: () => invoke('win:action', 'minimize'),
    close: () => invoke('win:action', 'close'),
    togglePin: () => invoke('win:action', 'togglePin'),
    fit: (height) => invoke('win:fit', height),
  },
  on: {
    progress: (cb) => subscribe('job:progress', cb),
    queue: (cb) => subscribe('job:queue', cb),
    state: (cb) => subscribe('job:state', cb),
    meta: (cb) => subscribe('job:meta', cb),
    done: (cb) => subscribe('job:done', cb),
    add: (cb) => subscribe('job:add', cb),
    toast: (cb) => subscribe('toast', cb),
  },
});
