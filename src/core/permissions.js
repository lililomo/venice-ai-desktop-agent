'use strict';

const path = require('path');
const { isInside } = require('./util');
const { t } = require('../shared/i18n');

/** Commands that always need a fresh confirmation, whatever the mode or earlier "always allow". */
const DESTRUCTIVE = [
  /\b(remove-item|rm|ri|del|erase|rd|rmdir)\b[^\n]*(\s-r(ecurse)?\b|\s-rf\b|\s-fr\b|\s\/s\b)/i,
  /\bformat(-volume)?\s+[a-z]:?/i,
  /\b(clear-disk|initialize-disk|remove-partition|diskpart)\b/i,
  /\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f|push\s+[^\n]*(--force|-f\b)|checkout\s+--\s|branch\s+-D)/i,
  /\b(stop-computer|restart-computer|shutdown(\.exe)?)\b/i,
  /\breg(\.exe)?\s+delete\b/i,
  /\b(remove-itemproperty|set-executionpolicy|bcdedit|vssadmin|cipher\s+\/w)\b/i,
  /\b(drop\s+(table|database)|truncate\s+table)\b/i,
];

const CHAIN_SPLIT = /;|&&|\|\||\||\r?\n|&(?!&)/;
const RISKY_CONSTRUCT = /\$\(|@\(|`|\b(iex|invoke-expression|start-process|saps)\b/i;

function isDestructive(command) {
  return DESTRUCTIVE.some((re) => re.test(command));
}

function commandTokens(command) {
  return command
    .split(CHAIN_SPLIT)
    .map((seg) => seg.trim())
    .filter(Boolean)
    .map((seg) => {
      const first = seg.replace(/^[&.]\s*/, '').split(/\s+/)[0].replace(/^["']|["']$/g, '');
      return path.basename(first).toLowerCase().replace(/\.(exe|cmd|bat|ps1|com)$/, '');
    })
    .filter(Boolean);
}

function execRuleKeys(command) {
  if (RISKY_CONSTRUCT.test(command)) return [`exec-exact:${command.trim()}`];
  return [...new Set(commandTokens(command))].map((tok) => `exec:${tok}`);
}

/**
 * Permission modes:
 *  manual – ask before commands, file edits, browser actions and reads outside the folder
 *           (with "always allow" per session).
 *  auto   – run them on their own; still ask for clearly destructive commands and for
 *           edits outside the working folder.
 *  bypass – never ask; everything is allowed.
 * Questions with options (ask_user) are never answered automatically, in any mode.
 */
const MODES = ['manual', 'auto', 'bypass'];

/** Maps old names (ask, auto-edit, auto-all) and junk to one of MODES. */
function normalizeMode(mode) {
  if (MODES.includes(mode)) return mode;
  if (mode === 'auto-all') return 'auto';
  return 'manual';
}

/**
 * Decide whether a tool call may run on its own or needs the user's OK.
 * Returns { action: 'allow' | 'ask', reason, canAlways, alwaysKeys, alwaysLabel, danger }.
 */
function decide(tool, args, { mode = 'manual', workdir, alwaysAllow = [] }) {
  mode = normalizeMode(mode);
  const kind = tool.kind;
  // Questions wait for the user inside the tool itself; bypass allows everything else.
  if (kind === 'question' || mode === 'bypass') return { action: 'allow' };

  const allowed = new Set(alwaysAllow);
  const auto = mode === 'auto';
  let outside = false;
  if (typeof tool.paths === 'function') {
    try {
      outside = tool.paths(args, workdir).some((p) => !isInside(p, workdir));
    } catch {
      outside = false;
    }
  }

  if (kind === 'read' || kind === 'browser-read' || kind === 'network') {
    if (outside && !auto && !allowed.has('read-outside')) {
      return ask(t('Membaca di luar folder kerja.'), ['read-outside'], t('Izinkan membaca di luar folder kerja (sesi ini)'));
    }
    return { action: 'allow' };
  }

  if (kind === 'edit') {
    if (outside) return { action: 'ask', reason: t('Mengubah file di LUAR folder kerja.'), canAlways: false, danger: true };
    if (auto || allowed.has('edit')) return { action: 'allow' };
    return ask(t('Mengubah file.'), ['edit'], t('Izinkan semua edit file di sesi ini'));
  }

  if (kind === 'exec') {
    const command = String(args.command || '');
    if (isDestructive(command)) {
      return { action: 'ask', reason: t('Perintah ini bisa menghapus atau merusak data. Periksa baik-baik.'), canAlways: false, danger: true };
    }
    if (auto) return { action: 'allow' };
    const keys = execRuleKeys(command);
    if (keys.length && keys.every((k) => allowed.has(k))) return { action: 'allow' };
    const label = keys[0]?.startsWith('exec-exact:')
      ? t('Selalu izinkan perintah persis ini (sesi ini)')
      : t('Selalu izinkan {commands} (sesi ini)', { commands: keys.map((k) => `"${k.slice(5)}"`).join(', ') });
    return ask(t('Menjalankan perintah di komputer Anda.'), keys, label);
  }

  if (kind === 'browser-act') {
    if (auto || allowed.has('browser-act')) return { action: 'allow' };
    return ask(t('Berinteraksi dengan halaman di browser.'), ['browser-act'], t('Izinkan semua aksi browser di sesi ini'));
  }

  return ask(t('Aksi tidak dikenal.'), [], '');
}

function ask(reason, keys, label) {
  return { action: 'ask', reason, canAlways: keys.length > 0, alwaysKeys: keys, alwaysLabel: label, danger: false };
}

function grantAlways(session, decision) {
  session.alwaysAllow = session.alwaysAllow || [];
  for (const k of decision.alwaysKeys || []) if (!session.alwaysAllow.includes(k)) session.alwaysAllow.push(k);
}

module.exports = { decide, grantAlways, isDestructive, commandTokens, execRuleKeys, normalizeMode, MODES };
