'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, safeStorage, Menu, net, session: electronSession } = require('electron');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { Store } = require('./store');
const { VeniceClient } = require('../core/venice');
const { BalanceTracker } = require('../core/balance');
const { MODES } = require('../core/permissions');
const { runAgent } = require('../core/agent');
const { ProcessManager } = require('../core/tools/shell');
const { BrowserManager } = require('../core/tools/browser');
const { storeAttachments, removeSessionAttachments } = require('../core/attachments');
const project = require('../core/project');
const { Updater, finishPortableUpdate, cleanDownloads } = require('./updater');
const i18n = require('../shared/i18n');
const { t } = i18n;

if (process.env.VENICE_AGENT_DATA_DIR) app.setPath('userData', process.env.VENICE_AGENT_DATA_DIR);

if (!app.requestSingleInstanceLock()) {
  app.quit();
}

// Set by the previous version when this portable copy was started by an update. Read once, so
// the commands the agent runs do not inherit it.
const portableFile = process.env.PORTABLE_EXECUTABLE_FILE || '';
const replacesFile = process.env.VENICE_AGENT_REPLACES || '';
delete process.env.VENICE_AGENT_REPLACES;

let win = null;
let store = null;
let browser = null;
const processes = new ProcessManager();
const runs = new Map(); // sessionId -> AbortController
const pendingPermissions = new Map(); // requestId -> { resolve, sessionId, kind: 'permission' | 'question', danger }
let modelCache = { at: 0, sig: '', list: [] };

function send(sessionId, ev) {
  if (win && !win.isDestroyed()) win.webContents.send('agent:event', { sessionId, ...ev });
}

const balance = new BalanceTracker((snap) => send(null, { type: 'balance', balance: snap }));
let balanceSig = ''; // which key/URL the balance belongs to
let balanceFetch = null;

/**
 * Venice calls go through Chromium's network stack (the same one Edge/Chrome use) rather
 * than Node's fetch: it keeps one HTTP/2 connection, caches DNS, retries a dropped
 * idle connection on its own and follows the Windows proxy settings.
 */
let apiSession = null;
function apiFetch(url, init) {
  if (!apiSession) apiSession = electronSession.fromPartition('venice-api', { cache: false });
  return apiSession.fetch(url, init);
}

/** Network failures go to <data>/logs/network.log, with the low-level cause. */
function logNetworkError(err, info) {
  try {
    const dir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'network.log');
    try {
      if (fs.statSync(file).size > 512 * 1024) fs.renameSync(file, `${file}.old`);
    } catch {
      /* no log yet */
    }
    fs.appendFileSync(file, `${new Date().toISOString()} ${info.phase} ${info.path} | ${err.detail || err.message}\n`);
  } catch {
    /* logging is best effort */
  }
}

function keySig(settings) {
  return settings.apiKey ? `${settings.baseUrl}|${settings.apiKey}` : '';
}

function clientFor(settings) {
  const sig = keySig(settings);
  return new VeniceClient({
    apiKey: settings.apiKey,
    baseUrl: settings.baseUrl,
    fetchImpl: apiFetch,
    onNetworkError: logNetworkError,
    onBalance: (info) => {
      if (sig !== balanceSig) return; // the key changed while this call was running
      if (info.insufficient) balance.insufficient();
      else balance.fromHeaders(info);
    },
  });
}

/** Starts the balance over when the API key or URL changed. Returns the settings. */
function syncBalanceKey() {
  const settings = store.getSettings();
  const sig = keySig(settings);
  if (sig !== balanceSig) {
    balanceSig = sig;
    balance.reset(!!settings.apiKey);
  }
  return settings;
}

/**
 * Asks GET /billing/balance. With an ordinary key Venice refuses it (admin keys only);
 * then the balance comes from the headers of the model calls, and we stop asking
 * unless the user presses refresh.
 */
function refreshBalance(force = false) {
  const settings = syncBalanceKey();
  if (!settings.apiKey) return Promise.resolve(balance.snapshot());
  if (!force && balance.endpoint === 'admin-required') return Promise.resolve(balance.snapshot());
  if (balanceFetch) return balanceFetch;
  const sig = balanceSig;
  balanceFetch = (async () => {
    try {
      const parsed = await clientFor(settings).getBalance(AbortSignal.timeout(15000));
      if (sig === balanceSig) balance.fromEndpoint(parsed);
    } catch (e) {
      if (sig === balanceSig) balance.endpointFailed(e);
    } finally {
      balanceFetch = null;
    }
    return balance.snapshot();
  })();
  return balanceFetch;
}

async function getModels(force = false) {
  const settings = store.getSettings();
  const sig = `${settings.baseUrl}|${settings.apiKey}`;
  if (!force && modelCache.sig === sig && modelCache.list.length && Date.now() - modelCache.at < 10 * 60 * 1000) {
    return modelCache.list;
  }
  const list = await clientFor(settings).listModels(AbortSignal.timeout(20000));
  modelCache = { at: Date.now(), sig, list };
  return list;
}

/* ---------------- updates ---------------- */

const UPDATE_FIRST_CHECK = 8 * 1000;
const UPDATE_INTERVAL = 4 * 60 * 60 * 1000;
let updater = null;
let afterQuit = null; // { file, args, env }: started when this instance has closed

function setupUpdater() {
  updater = new Updater({
    version: app.getVersion(),
    fetchImpl: (url, init) => net.fetch(url, init),
    tempDir: app.getPath('temp'),
    portableFile,
    supported: app.isPackaged,
    // Another address is allowed for testing: files are only accepted with the signature of the real key.
    ...(process.env.VENICE_AGENT_UPDATE_URL ? { baseUrl: process.env.VENICE_AGENT_UPDATE_URL } : {}),
    ...(!app.isPackaged && process.env.VENICE_AGENT_UPDATE_KEY ? { publicKey: process.env.VENICE_AGENT_UPDATE_KEY } : {}),
    onState: (snap) => send(null, { type: 'update', update: snap }),
  });
  const auto = () => {
    if (store.getSettings().autoUpdate !== false) updater.check().catch(() => {});
  };
  setTimeout(auto, UPDATE_FIRST_CHECK);
  setInterval(auto, UPDATE_INTERVAL);
  finishPortableUpdate(portableFile, replacesFile).catch(() => {});
  // The installer that started this version may still be closing.
  if (app.isPackaged && !portableFile) setTimeout(() => cleanDownloads(app.getPath('temp'), app.getVersion()), 5000);
}

async function installUpdate() {
  try {
    afterQuit = await updater.installCommand();
  } catch (e) {
    return { ok: false, error: e.message };
  }
  app.quit();
  return { ok: true };
}

app.on('quit', () => {
  if (!afterQuit) return;
  app.releaseSingleInstanceLock();
  const child = spawn(afterQuit.file, afterQuit.args, { detached: true, stdio: 'ignore', env: afterQuit.env });
  child.on('error', () => {});
  child.unref();
});

/** A project folder the window may browse: only folders of a session or of the project list. */
function projectRoot(dir) {
  const key = (p) => path.resolve(String(p || '')).toLowerCase();
  const wanted = key(dir);
  const settings = store.getSettings();
  const known = [settings.lastWorkdir, ...(settings.projects || []).map((p) => p.path), ...store.listSessions().map((s) => s.workdir)];
  if (!dir || !known.some((p) => p && key(p) === wanted)) throw new Error(t('Folder kerja tidak valid.'));
  return path.resolve(dir);
}

function sessionForWindow(s) {
  if (!s) return null;
  const { messages, ...rest } = s;
  return { ...rest, running: runs.has(s.id), messageCount: messages.length };
}

function attachmentsDir(sessionId) {
  return path.join(app.getPath('userData'), 'attachments', String(sessionId).replace(/[^a-z0-9_-]/gi, ''));
}

async function startRun(sessionId, text, rawAttachments) {
  const session = store.getSession(sessionId);
  if (!session) return { ok: false, error: t('Sesi tidak ditemukan.') };
  if (runs.has(sessionId)) return { ok: false, error: t('Agen masih bekerja di sesi ini.') };
  const settings = syncBalanceKey();
  if (!settings.apiKey) return { ok: false, error: t('API key Venice belum diatur. Buka Pengaturan untuk memasukkannya.'), needsKey: true };
  if (!session.model) return { ok: false, error: t('Pilih model terlebih dahulu.') };
  if (!fs.existsSync(session.workdir)) return { ok: false, error: t('Folder kerja tidak ditemukan: {path}', { path: session.workdir }) };
  let attachments = [];
  try {
    attachments = storeAttachments(rawAttachments, attachmentsDir(sessionId));
  } catch (e) {
    return { ok: false, error: t('Lampiran gagal disiapkan: {error}', { error: e.message }) };
  }
  if (!text && !attachments.length) return { ok: false, error: t('Pesan kosong.') };

  const controller = new AbortController();
  runs.set(sessionId, controller);
  send(sessionId, { type: 'run-state', running: true });

  (async () => {
    let models = modelCache.list;
    if (!models.length) {
      try {
        models = await getModels();
      } catch {
        models = [];
      }
    }
    let reason = 'error';
    try {
      reason = await runAgent({
        session,
        userText: text,
        attachments,
        settings,
        client: clientFor(settings),
        models,
        signal: controller.signal,
        emit: (ev) => send(sessionId, ev),
        askPermission: (requestId, meta = {}) =>
          new Promise((resolve) => {
            if (controller.signal.aborted) return resolve({ decision: 'deny' });
            pendingPermissions.set(requestId, { resolve, sessionId, kind: meta.kind || 'permission', danger: !!meta.danger });
          }),
        services: { processes, browser },
        persist: async () => store.saveSession(session),
      });
    } catch (e) {
      const item = { type: 'notice', id: `n${Date.now()}`, level: 'error', text: t('Kesalahan internal: {error}', { error: e.message }), ts: Date.now() };
      session.items.push(item);
      send(sessionId, { type: 'item', item });
    } finally {
      runs.delete(sessionId);
      for (const [id, p] of pendingPermissions) if (p.sessionId === sessionId) pendingPermissions.delete(id);
      session.updatedAt = Date.now();
      try {
        store.saveSession(session);
      } catch {
        /* disk error; nothing else to do */
      }
      send(sessionId, { type: 'run-state', running: false, reason });
      refreshBalance(false).catch(() => {});
    }
  })();
  return { ok: true };
}

function stopRun(sessionId) {
  const c = runs.get(sessionId);
  if (c) c.abort();
  for (const [id, p] of pendingPermissions) {
    if (p.sessionId === sessionId) {
      pendingPermissions.delete(id);
      p.resolve({ decision: 'deny' });
    }
  }
  return { ok: true };
}

/**
 * After the user switches a running session to Auto or Bypass, confirmations that are
 * already on screen get the answer the new mode would have given. Questions with
 * options always stay for the user.
 */
function settlePendingForMode(sessionId, mode) {
  for (const [id, p] of pendingPermissions) {
    if (p.sessionId !== sessionId || p.kind !== 'permission') continue;
    if (mode === 'bypass' || (mode === 'auto' && !p.danger)) {
      pendingPermissions.delete(id);
      p.resolve({ decision: 'allow' });
    }
  }
}

function registerIpc() {
  ipcMain.handle('settings:get', () => store.publicSettings());
  ipcMain.handle('settings:set', (_e, partial) => {
    const before = store.getSettings();
    const out = store.setSettings(partial || {});
    const after = store.getSettings();
    i18n.setLang(after.language);
    if (before.apiKey !== after.apiKey || before.baseUrl !== after.baseUrl) {
      modelCache = { at: 0, sig: '', list: [] };
      if (after.apiKey) refreshBalance(false).catch(() => {});
      else syncBalanceKey();
    }
    if (before.browserChannel !== after.browserChannel || before.browserHeadless !== after.browserHeadless || before.browserPath !== after.browserPath) {
      browser.close().catch(() => {});
    }
    return out;
  });

  ipcMain.handle('models:list', async (_e, opts) => {
    const settings = store.getSettings();
    if (!settings.apiKey) return { models: [], error: t('API key belum diatur.') };
    try {
      return { models: await getModels(!!(opts && opts.force)) };
    } catch (e) {
      return { models: modelCache.list, error: e.message };
    }
  });

  ipcMain.handle('billing:balance', (_e, opts) => refreshBalance(!!(opts && opts.force)));

  ipcMain.handle('dialog:pickFolder', async (_e, defaultPath) => {
    const r = await dialog.showOpenDialog(win, {
      title: t('Buka folder proyek'),
      defaultPath: defaultPath && fs.existsSync(defaultPath) ? defaultPath : undefined,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    store.addProject(r.filePaths[0]);
    return r.filePaths[0];
  });

  ipcMain.handle('sessions:list', () => store.listSessions().map((s) => ({ ...s, running: runs.has(s.id) })));
  ipcMain.handle('sessions:get', (_e, id) => sessionForWindow(store.getSession(id)));
  ipcMain.handle('sessions:create', (_e, opts) => {
    const workdir = opts && opts.workdir;
    if (!workdir || !fs.existsSync(workdir)) throw new Error(t('Folder kerja tidak valid.'));
    store.addProject(workdir);
    if (opts.model) store.setSettings({ defaultModel: opts.model });
    return sessionForWindow(store.createSession(opts));
  });
  ipcMain.handle('sessions:update', (_e, id, changes) => {
    const s = store.getSession(id);
    if (!s) return null;
    if (typeof changes.title === 'string' && changes.title.trim()) {
      s.title = changes.title.trim().slice(0, 120);
      s.titled = true;
    }
    if (typeof changes.model === 'string') {
      s.model = changes.model;
      store.setSettings({ defaultModel: changes.model });
    }
    if (MODES.includes(changes.permissionMode)) {
      s.permissionMode = changes.permissionMode;
      settlePendingForMode(id, s.permissionMode);
    }
    if (typeof changes.workdir === 'string' && fs.existsSync(changes.workdir) && !runs.has(id)) s.workdir = changes.workdir;
    if (changes.resetAlwaysAllow) s.alwaysAllow = [];
    store.saveSession(s);
    return sessionForWindow(s);
  });
  ipcMain.handle('sessions:delete', (_e, id) => {
    stopRun(id);
    store.deleteSession(id);
    removeSessionAttachments(attachmentsDir(id));
    return true;
  });

  ipcMain.handle('agent:send', (_e, id, text, attachments) => startRun(id, String(text || '').trim(), Array.isArray(attachments) ? attachments : []));
  ipcMain.handle('project:open', (_e, dir) => {
    if (typeof dir !== 'string' || !fs.existsSync(dir)) return { ok: false, error: t('Folder kerja tidak ditemukan: {path}', { path: dir }) };
    store.addProject(dir);
    return { ok: true, settings: store.publicSettings() };
  });
  ipcMain.handle('project:remove', (_e, dir) => store.removeProject(String(dir || '')));
  ipcMain.handle('project:list', async (_e, dir, rel) => {
    try {
      return { ok: true, ...(await project.listDir(projectRoot(dir), rel)) };
    } catch (e) {
      return { ok: false, error: e.message, entries: [], more: 0 };
    }
  });
  ipcMain.handle('project:search', async (_e, dir, query) => {
    try {
      return await project.searchFiles(projectRoot(dir), String(query || '').slice(0, 200));
    } catch {
      return [];
    }
  });
  ipcMain.handle('project:preview', async (_e, dir, rel) => {
    try {
      return { ok: true, ...(await project.readPreview(projectRoot(dir), rel)) };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('update:state', () => updater.snapshot());
  ipcMain.handle('update:check', () => updater.check());
  ipcMain.handle('update:download', () => updater.download());
  ipcMain.handle('update:install', () => installUpdate());

  ipcMain.handle('agent:stop', (_e, id) => stopRun(id));
  ipcMain.handle('permission:respond', (_e, requestId, decision, feedback) => {
    const p = pendingPermissions.get(requestId);
    if (!p) return false;
    pendingPermissions.delete(requestId);
    p.resolve({ decision: ['allow', 'always', 'deny'].includes(decision) ? decision : 'deny', feedback });
    return true;
  });
  ipcMain.handle('question:answer', (_e, requestId, answer) => {
    const p = pendingPermissions.get(requestId);
    if (!p || p.kind !== 'question') return false;
    pendingPermissions.delete(requestId);
    const text = String(answer ?? '').trim().slice(0, 4000);
    p.resolve(text ? { decision: 'answer', answer: text } : { decision: 'deny' });
    return true;
  });

  ipcMain.handle('shell:openPath', async (_e, p) => {
    if (typeof p === 'string' && fs.existsSync(p)) await shell.openPath(p);
  });
  ipcMain.handle('shell:openExternal', async (_e, url) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) await shell.openExternal(url);
  });
  ipcMain.handle('app:info', () => ({ version: app.getVersion(), userData: app.getPath('userData') }));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1300,
    height: 860,
    minWidth: 880,
    minHeight: 560,
    title: 'Venice Agent',
    backgroundColor: '#0d0f13',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#0d0f13', symbolColor: '#c7ccd6', height: 40 },
    icon: path.join(__dirname, '..', 'renderer', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  // Only a reload of the app's own page is allowed (used when the language changes).
  win.webContents.on('will-navigate', (e, url) => {
    if (url !== win.webContents.getURL()) e.preventDefault();
  });
  win.webContents.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i'))) {
      win.webContents.toggleDevTools();
    }
  });
  win.on('closed', () => {
    win = null;
  });
}

app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  store = new Store(app.getPath('userData'), safeStorage);
  if (!(store.raw && store.raw.language)) {
    // First start follows the system language; existing installs keep Indonesian.
    store.setSettings({ language: store.fresh ? (app.getLocale().toLowerCase().startsWith('id') ? 'id' : 'en') : 'id' });
  }
  i18n.setLang(store.getSettings().language);
  browser = new BrowserManager({ getSettings: () => store.getSettings(), profileDir: path.join(app.getPath('userData'), 'browser-profile') });
  registerIpc();
  createWindow();
  setupUpdater();
});

let quitting = false;
app.on('before-quit', (e) => {
  if (quitting) return;
  quitting = true;
  for (const c of runs.values()) c.abort();
  processes.killAll();
  if (browser && browser.context) {
    e.preventDefault();
    browser.close().finally(() => app.quit());
  }
});

app.on('window-all-closed', () => app.quit());
