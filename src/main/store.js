'use strict';

const fs = require('fs');
const path = require('path');
const { newId } = require('../core/util');
const { normalizeMode } = require('../core/permissions');

const DEFAULT_SETTINGS = {
  baseUrl: 'https://api.venice.ai/api/v1',
  defaultModel: '',
  permissionMode: 'manual',
  toolMode: 'auto',
  shell: 'powershell',
  browserEnabled: true,
  browserChannel: 'msedge',
  browserPath: '',
  browserHeadless: false,
  includeVeniceSystemPrompt: false,
  webSearch: 'off',
  maxSteps: 50,
  temperature: '',
  maxTokens: '',
  customInstructions: '',
  lastWorkdir: '',
  language: '',
  projectMemory: true,
  projects: [], // folders opened as projects: [{ path, at }]
  collapsedProjects: [],
  sidebarWidth: 0, // 0 = the default width
  sidebarHidden: false,
  filesWidth: 0,
  filesHidden: false,
  autoUpdate: true,
  lastVersion: '',
};

function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1), 'utf8');
  fs.renameSync(tmp, file);
}

/** Copy of a session that is safe to write to disk: only the newest images are kept. */
function serializable(session) {
  const s = { ...session };
  let keep = 1;
  s.messages = [...session.messages]
    .reverse()
    .map((m) => {
      if (!Array.isArray(m.content) || !m.content.some((p) => p.type === 'image_url')) return m;
      if (keep-- > 0) return m;
      const text = m.content.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
      return { ...m, content: `${text}\n[gambar lama dihapus]` };
    })
    .reverse();
  let keepUi = 12;
  s.items = [...session.items]
    .reverse()
    .map((it) => {
      const { live, ...rest } = it;
      if (rest.image && keepUi-- <= 0) return { ...rest, image: undefined, imageDropped: true };
      return rest;
    })
    .reverse();
  return s;
}

class Store {
  constructor(dir, safeStorage) {
    this.dir = dir;
    this.safeStorage = safeStorage;
    this.settingsFile = path.join(dir, 'settings.json');
    this.sessionsDir = path.join(dir, 'sessions');
    // No settings file yet: first start, so the language may follow the system locale.
    this.fresh = !fs.existsSync(this.settingsFile);
    fs.mkdirSync(this.sessionsDir, { recursive: true });
    this.raw = this.loadSettingsFile();
    this.cache = new Map();
  }

  loadSettingsFile() {
    try {
      return JSON.parse(fs.readFileSync(this.settingsFile, 'utf8'));
    } catch {
      return {};
    }
  }

  decryptKey() {
    const r = this.raw;
    if (r.apiKeyEnc && this.safeStorage) {
      try {
        return this.safeStorage.decryptString(Buffer.from(r.apiKeyEnc, 'base64'));
      } catch {
        return '';
      }
    }
    return r.apiKeyPlain || '';
  }

  /** Full settings including the API key (main process only). */
  getSettings() {
    const { apiKeyEnc, apiKeyPlain, ...rest } = this.raw;
    const apiKey = this.decryptKey() || process.env.VENICE_API_KEY || '';
    const s = { ...DEFAULT_SETTINGS, ...rest, apiKey };
    s.permissionMode = normalizeMode(s.permissionMode);
    s.language = s.language === 'en' ? 'en' : 'id';
    return s;
  }

  /** Settings for the window: the key itself never leaves the main process. */
  publicSettings() {
    const { apiKey, ...rest } = this.getSettings();
    const fromEnv = !this.decryptKey() && !!process.env.VENICE_API_KEY;
    return {
      ...rest,
      hasApiKey: !!apiKey,
      apiKeyFromEnv: fromEnv,
      apiKeyPreview: apiKey ? `${apiKey.slice(0, 4)}…${apiKey.slice(-4)}` : '',
      keyEncrypted: !!(this.safeStorage && this.safeStorage.isEncryptionAvailable()),
    };
  }

  setSettings(partial) {
    const next = { ...this.raw };
    for (const [k, v] of Object.entries(partial || {})) {
      if (k === 'apiKey') continue;
      if (k in DEFAULT_SETTINGS) next[k] = v;
    }
    if (typeof partial.apiKey === 'string') {
      const key = partial.apiKey.trim().replace(/^Bearer\s+/i, '');
      delete next.apiKeyEnc;
      delete next.apiKeyPlain;
      if (key) {
        if (this.safeStorage && this.safeStorage.isEncryptionAvailable()) {
          next.apiKeyEnc = this.safeStorage.encryptString(key).toString('base64');
        } else {
          next.apiKeyPlain = key;
        }
      }
    }
    this.raw = next;
    writeJsonAtomic(this.settingsFile, next);
    return this.publicSettings();
  }

  /** Remembers a folder in the project list (newest first, no duplicates). */
  addProject(folder) {
    const key = (p) => path.resolve(p).toLowerCase();
    const list = (this.getSettings().projects || []).filter((p) => p && p.path && key(p.path) !== key(folder));
    return this.setSettings({ projects: [{ path: path.resolve(folder), at: Date.now() }, ...list].slice(0, 50), lastWorkdir: folder });
  }

  removeProject(folder) {
    const key = (p) => path.resolve(p).toLowerCase();
    return this.setSettings({ projects: (this.getSettings().projects || []).filter((p) => p && p.path && key(p.path) !== key(folder)) });
  }

  sessionFile(id) {
    return path.join(this.sessionsDir, `${String(id).replace(/[^a-z0-9_-]/gi, '')}.json`);
  }

  listSessions() {
    const out = [];
    for (const f of fs.readdirSync(this.sessionsDir)) {
      if (!f.endsWith('.json')) continue;
      const id = f.slice(0, -5);
      const s = this.cache.get(id) || this.readSession(id);
      if (s) out.push({ id: s.id, title: s.title, workdir: s.workdir, model: s.model, updatedAt: s.updatedAt, createdAt: s.createdAt });
    }
    out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return out;
  }

  readSession(id) {
    try {
      const s = JSON.parse(fs.readFileSync(this.sessionFile(id), 'utf8'));
      s.items = s.items || [];
      s.messages = s.messages || [];
      s.permissionMode = normalizeMode(s.permissionMode);
      // A run cannot survive a restart: clear leftover "running" states.
      for (const it of s.items) {
        if (it.status === 'running' || it.status === 'waiting') {
          it.status = 'cancelled';
          it.permission = null;
          it.question = null;
        }
        if (it.streaming) it.streaming = false;
      }
      return s;
    } catch {
      return null;
    }
  }

  getSession(id) {
    if (this.cache.has(id)) return this.cache.get(id);
    const s = this.readSession(id);
    if (s) this.cache.set(id, s);
    return s;
  }

  createSession({ workdir, model, permissionMode }) {
    const now = Date.now();
    const s = {
      id: newId('s'),
      title: 'Sesi baru',
      titled: false,
      workdir,
      model: model || '',
      permissionMode: normalizeMode(permissionMode || this.getSettings().permissionMode),
      alwaysAllow: [],
      messages: [],
      items: [],
      usage: null,
      createdAt: now,
      updatedAt: now,
    };
    this.cache.set(s.id, s);
    this.saveSession(s);
    return s;
  }

  saveSession(session) {
    writeJsonAtomic(this.sessionFile(session.id), serializable(session));
  }

  deleteSession(id) {
    this.cache.delete(id);
    try {
      fs.unlinkSync(this.sessionFile(id));
    } catch {
      /* already gone */
    }
  }
}

module.exports = { Store, DEFAULT_SETTINGS };
