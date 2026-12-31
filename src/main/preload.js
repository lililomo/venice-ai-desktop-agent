'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (partial) => ipcRenderer.invoke('settings:set', partial),
  listModels: (opts) => ipcRenderer.invoke('models:list', opts),
  getBalance: (opts) => ipcRenderer.invoke('billing:balance', opts),
  pickFolder: (defaultPath) => ipcRenderer.invoke('dialog:pickFolder', defaultPath),
  listSessions: () => ipcRenderer.invoke('sessions:list'),
  getSession: (id) => ipcRenderer.invoke('sessions:get', id),
  createSession: (opts) => ipcRenderer.invoke('sessions:create', opts),
  updateSession: (id, changes) => ipcRenderer.invoke('sessions:update', id, changes),
  deleteSession: (id) => ipcRenderer.invoke('sessions:delete', id),
  send: (id, text, attachments) => ipcRenderer.invoke('agent:send', id, text, attachments),
  /** Real path of a picked, dropped or pasted file ('' for a pasted image or other in-memory data). */
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file) || '';
    } catch {
      return '';
    }
  },
  stop: (id) => ipcRenderer.invoke('agent:stop', id),
  respondPermission: (requestId, decision, feedback) => ipcRenderer.invoke('permission:respond', requestId, decision, feedback),
  answerQuestion: (requestId, answer) => ipcRenderer.invoke('question:answer', requestId, answer),
  openProject: (dir) => ipcRenderer.invoke('project:open', dir),
  removeProject: (dir) => ipcRenderer.invoke('project:remove', dir),
  listProjectDir: (dir, rel) => ipcRenderer.invoke('project:list', dir, rel),
  searchProjectFiles: (dir, query) => ipcRenderer.invoke('project:search', dir, query),
  previewProjectFile: (dir, rel) => ipcRenderer.invoke('project:preview', dir, rel),
  updateState: () => ipcRenderer.invoke('update:state'),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  downloadUpdate: () => ipcRenderer.invoke('update:download'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  openPath: (p) => ipcRenderer.invoke('shell:openPath', p),
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),
  appInfo: () => ipcRenderer.invoke('app:info'),
  onEvent: (cb) => {
    const handler = (_e, ev) => cb(ev);
    ipcRenderer.on('agent:event', handler);
    return () => ipcRenderer.removeListener('agent:event', handler);
  },
});
