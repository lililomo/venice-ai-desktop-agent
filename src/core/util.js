'use strict';

const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { t } = require('../shared/i18n');

function newId(prefix = '') {
  return prefix + crypto.randomBytes(6).toString('hex');
}

/** Resolve a path the model gave us against the session's working folder. */
function resolvePath(p, workdir) {
  if (p === undefined || p === null || String(p).trim() === '') {
    throw new Error(t('Parameter "{name}" wajib diisi.', { name: 'path' }));
  }
  let s = String(p).trim().replace(/^["']|["']$/g, '');
  if (s === '~' || s.startsWith('~/') || s.startsWith('~\\')) s = path.join(os.homedir(), s.slice(1));
  return path.resolve(workdir, s);
}

/** True when `child` is `parent` itself or somewhere inside it (case-insensitive on Windows). */
function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function relDisplay(full, workdir) {
  if (!workdir) return full;
  return isInside(full, workdir) ? (path.relative(workdir, full) || '.') : full;
}

/** Keep the start and end of long text, cutting the middle. */
function truncateMiddle(text, max) {
  if (typeof text !== 'string') text = String(text ?? '');
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.6);
  const tail = max - head;
  const cut = text.length - head - tail;
  return `${text.slice(0, head)}\n\n... [${t('{n} karakter dipotong', { n: cut })}] ...\n\n${text.slice(text.length - tail)}`;
}

function truncateEnd(text, max) {
  if (typeof text !== 'string') text = String(text ?? '');
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n... [${t('{n} karakter dipotong', { n: text.length - max })}]`;
}

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g;
function stripAnsi(s) {
  return s.replace(ANSI_RE, '');
}

/** Remove <think>…</think> blocks some reasoning models put inside the answer text. */
function stripThinking(text) {
  if (!text) return '';
  let t = text.replace(/<think>[\s\S]*?<\/think>/gi, '');
  // Some models omit the opening tag: everything up to a lone </think> is reasoning.
  const close = t.toLowerCase().indexOf('</think>');
  if (close >= 0) t = t.slice(close + '</think>'.length);
  // An unclosed <think> means the answer never started.
  const open = t.toLowerCase().indexOf('<think>');
  if (open >= 0) t = t.slice(0, open);
  return t.trim();
}

/** Lenient JSON parsing for tool arguments written by models. */
function tryParseJson(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s) return {};
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  const attempts = [s, s.replace(/,\s*([}\]])/g, '$1')];
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first >= 0 && last > first) attempts.push(s.slice(first, last + 1));
  for (const a of attempts) {
    try {
      const v = JSON.parse(a);
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    } catch {
      /* try next */
    }
  }
  return null;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function abortError() {
  const e = new Error(t('Dibatalkan'));
  e.name = 'AbortError';
  return e;
}

function isAbort(e, signal) {
  return signal?.aborted || e?.name === 'AbortError';
}

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

module.exports = {
  newId,
  resolvePath,
  isInside,
  relDisplay,
  truncateMiddle,
  truncateEnd,
  stripAnsi,
  stripThinking,
  tryParseJson,
  sleep,
  abortError,
  isAbort,
  formatBytes,
};
