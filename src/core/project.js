'use strict';

/** The project folder as the window and the model see it: file tree, search, notes, preview. */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const fg = require('fast-glob');
const { isInside } = require('./util');
const { inspectImage } = require('./images');
const { decodeText } = require('./attachments');

/** Folders that only hold tools' own data: hidden in the tree and never searched. */
const HIDDEN = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', '.next', '.svn', '.hg', '$RECYCLE.BIN', 'System Volume Information']);
const NOTE_FILES = ['VENICE.md', 'AGENTS.md', 'CLAUDE.md'];
const MAX_ENTRIES = 1000;
const NOTE_CHARS = 20000;

const byName = (a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });

/** Resolves a path from the window inside the project; anything outside it is refused. */
function inside(root, rel) {
  const full = path.resolve(root, String(rel || '.'));
  if (!isInside(full, root)) throw new Error('outside the project folder');
  return full;
}

async function listDir(root, rel = '') {
  const full = inside(root, rel);
  const entries = (await fsp.readdir(full, { withFileTypes: true }))
    .filter((e) => !HIDDEN.has(e.name))
    .map((e) => ({ name: e.name, dir: e.isDirectory(), rel: path.relative(root, path.join(full, e.name)).replace(/\\/g, '/') }))
    .sort(byName);
  return { entries: entries.slice(0, MAX_ENTRIES), more: Math.max(0, entries.length - MAX_ENTRIES) };
}

/** Files whose path contains every word of the query; best matches (by file name) first. */
async function searchFiles(root, query, limit = 12) {
  const words = String(query || '').toLowerCase().split(/[\s/\\]+/).filter(Boolean);
  const found = [];
  const deadline = Date.now() + 1500;
  const stream = fg.stream('**/*', { cwd: root, onlyFiles: true, dot: false, suppressErrors: true, followSymbolicLinks: false, ignore: [...HIDDEN].map((d) => `**/${d}/**`) });
  for await (const entry of stream) {
    const p = String(entry);
    const low = p.toLowerCase();
    if (words.every((w) => low.includes(w))) {
      const base = low.slice(low.lastIndexOf('/') + 1);
      const first = words[0] || '';
      found.push({ rel: p, score: (base.startsWith(first) ? 0 : base.includes(first) ? 1 : 2) * 1000 + p.length });
    }
    if (found.length >= 4000 || Date.now() > deadline) break;
  }
  return found.sort((a, b) => a.score - b.score || a.rel.localeCompare(b.rel)).slice(0, limit).map((f) => f.rel);
}

/** A file for the preview in the files panel. */
async function readPreview(root, rel) {
  const full = inside(root, rel);
  const st = await fsp.stat(full);
  const out = { rel: path.relative(root, full).replace(/\\/g, '/'), path: full, size: st.size, kind: 'other' };
  if (!st.isFile()) return out;
  if (/\.(png|jpe?g|gif|webp)$/i.test(full)) {
    if (st.size > 8 * 1024 * 1024) return out;
    const buf = await fsp.readFile(full);
    const img = inspectImage(buf);
    if (img.ok) return { ...out, kind: 'image', dataUrl: `data:${img.mime};base64,${buf.toString('base64')}` };
    return { ...out, damaged: true };
  }
  const max = 300 * 1024;
  const fh = await fsp.open(full, 'r');
  try {
    const buf = Buffer.alloc(Math.min(st.size, max));
    await fh.read(buf, 0, buf.length, 0);
    const text = decodeText(buf);
    if (text !== null) return { ...out, kind: 'text', text, truncated: st.size > max };
  } finally {
    await fh.close();
  }
  return out;
}

/** Notes the project keeps for the agent. All of them count: VENICE.md must not hide a CLAUDE.md. */
function loadNotes(root) {
  const notes = [];
  for (const file of NOTE_FILES) {
    try {
      const text = fs.readFileSync(path.join(root, file), 'utf8');
      if (text.trim()) notes.push({ file, text: text.length > NOTE_CHARS ? `${text.slice(0, NOTE_CHARS)}\n[cut: read ${file} for the rest]` : text });
    } catch {
      /* not there */
    }
  }
  return notes;
}

function gitBranch(root) {
  try {
    const m = /^ref: refs\/heads\/(.+)$/m.exec(fs.readFileSync(path.join(root, '.git', 'HEAD'), 'utf8'));
    return m ? m[1].trim() : '';
  } catch {
    return '';
  }
}

/** A short first look at the folder for the system prompt, so the agent knows where it is. */
function snapshot(root, max = 60) {
  let entries = [];
  try {
    entries = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => !HIDDEN.has(e.name))
      .map((e) => ({ name: e.name, dir: e.isDirectory() }))
      .sort(byName);
  } catch {
    /* shown as empty */
  }
  const names = entries.slice(0, max).map((e) => (e.dir ? `${e.name}/` : e.name));
  if (entries.length > max) names.push(`… ${entries.length - max} more`);
  return { names, branch: gitBranch(root) };
}

module.exports = { listDir, searchFiles, readPreview, loadNotes, snapshot, NOTE_FILES };
