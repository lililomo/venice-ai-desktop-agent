'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const { resolvePath, truncateMiddle, stripAnsi, isAbort } = require('../util');
const { t } = require('../../shared/i18n');

const SHELLS = {
  powershell: { exe: 'powershell.exe', label: 'Windows PowerShell 5.1' },
  pwsh: { exe: 'pwsh.exe', label: 'PowerShell 7 (pwsh)' },
  cmd: { exe: process.env.ComSpec || 'cmd.exe', label: 'Command Prompt (cmd.exe)' },
};

const MODEL_OUTPUT_LIMIT = 30000;

function shellLabel(shell) {
  return (SHELLS[shell] || SHELLS.powershell).label;
}

function buildSpawn(shell, command) {
  if (shell === 'cmd') {
    return {
      exe: SHELLS.cmd.exe,
      args: ['/d', '/s', '/c', `"chcp 65001>nul & ${command}"`],
      verbatim: true,
    };
  }
  const prelude =
    "$ProgressPreference='SilentlyContinue';" +
    '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;' +
    '$OutputEncoding=[System.Text.Encoding]::UTF8;';
  const encoded = Buffer.from(prelude + command, 'utf16le').toString('base64');
  return {
    exe: (SHELLS[shell] || SHELLS.powershell).exe,
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', encoded],
    verbatim: false,
  };
}

/** PowerShell sometimes serialises error records as CLIXML on stderr; turn that back into text. */
function cleanClixml(text) {
  if (!text.includes('#< CLIXML')) return text;
  return text.replace(/#< CLIXML\r?\n?(<Objs[\s\S]*?<\/Objs>)/g, (_m, xml) => {
    const parts = [];
    xml.replace(/<S S="(?:Error|Warning|Output|Verbose|Debug|Information)">([\s\S]*?)<\/S>/g, (_x, s) => {
      parts.push(
        s
          .replace(/_x000D__x000A_/g, '\n')
          .replace(/_x000A_/g, '\n')
          .replace(/_x000D_/g, '')
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&quot;/g, '"')
          .replace(/&apos;/g, "'")
          .replace(/&amp;/g, '&'),
      );
    });
    return parts.join('');
  });
}

function killTree(pid) {
  if (!pid) return;
  try {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  } catch {
    /* already gone */
  }
}

/** Keeps the first and last part of a long output without holding all of it in memory. */
class OutputBuffer {
  constructor(headLimit = 60000, tailLimit = 60000) {
    this.head = '';
    this.tail = '';
    this.dropped = 0;
    this.headLimit = headLimit;
    this.tailLimit = tailLimit;
  }
  push(text) {
    if (this.head.length < this.headLimit) {
      const room = this.headLimit - this.head.length;
      this.head += text.slice(0, room);
      text = text.slice(room);
    }
    if (!text) return;
    this.tail += text;
    if (this.tail.length > this.tailLimit) {
      this.dropped += this.tail.length - this.tailLimit;
      this.tail = this.tail.slice(this.tail.length - this.tailLimit);
    }
  }
  toString() {
    const mid = this.dropped ? `\n... [${t('{n} karakter dipotong', { n: this.dropped })}] ...\n` : '';
    return this.head + mid + this.tail;
  }
}

function spawnShell(command, cwd, shell) {
  const { exe, args, verbatim } = buildSpawn(shell, command);
  return spawn(exe, args, {
    cwd,
    windowsHide: true,
    windowsVerbatimArguments: verbatim,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', CI: process.env.CI || '' },
  });
}

function attachDecoders(child, onText) {
  for (const stream of [child.stdout, child.stderr]) {
    const dec = new TextDecoder('utf-8');
    stream.on('data', (d) => onText(dec.decode(d, { stream: true })));
  }
}

function resolveCwd(args, ctx) {
  const cwd = args.cwd ? resolvePath(args.cwd, ctx.workdir) : ctx.workdir;
  if (!fs.existsSync(cwd)) throw new Error(t('Folder tidak ditemukan: {path}', { path: cwd }));
  return cwd;
}

function runForeground(command, cwd, ctx, timeoutMs) {
  return new Promise((resolve) => {
    const shell = ctx.settings.shell || 'powershell';
    let child;
    try {
      child = spawnShell(command, cwd, shell);
    } catch (e) {
      resolve({ ok: false, output: t('Gagal menjalankan shell ({shell}): {error}', { shell: shellLabel(shell), error: e.message }) });
      return;
    }
    const buf = new OutputBuffer();
    let timedOut = false;
    let cancelled = false;
    attachDecoders(child, (chunk) => {
      const clean = stripAnsi(chunk);
      buf.push(clean);
      ctx.onProgress?.(clean);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, timeoutMs);
    const onAbort = () => {
      cancelled = true;
      killTree(child.pid);
    };
    ctx.signal?.addEventListener('abort', onAbort, { once: true });

    child.on('error', (e) => {
      clearTimeout(timer);
      ctx.signal?.removeEventListener('abort', onAbort);
      resolve({ ok: false, output: t('Gagal menjalankan shell ({shell}): {error}', { shell: shellLabel(shell), error: e.message }) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      ctx.signal?.removeEventListener('abort', onAbort);
      const text = cleanClixml(buf.toString()).replace(/\r\n/g, '\n').trimEnd();
      let status = `Exit code: ${code}`;
      if (timedOut) status += ` ${t('(dihentikan: melewati batas {seconds} detik)', { seconds: Math.round(timeoutMs / 1000) })}`;
      if (cancelled) status += ` ${t('(dibatalkan pengguna)')}`;
      resolve({
        ok: code === 0 && !timedOut && !cancelled,
        output: `${status}\n\n${truncateMiddle(text || t('(tidak ada output)'), MODEL_OUTPUT_LIMIT)}`,
      });
    });
  });
}

class ProcessManager {
  constructor() {
    this.procs = new Map();
    this.counter = 0;
  }

  start(command, cwd, shell) {
    const id = `bg${++this.counter}`;
    const child = spawnShell(command, cwd, shell);
    const entry = { id, command, cwd, child, pid: child.pid, recent: '', exitCode: null, startedAt: Date.now() };
    attachDecoders(child, (chunk) => {
      const clean = stripAnsi(chunk);
      entry.recent += clean;
      if (entry.recent.length > 200000) entry.recent = entry.recent.slice(-100000);
    });
    child.on('close', (code) => {
      entry.exitCode = code;
    });
    child.on('error', (e) => {
      entry.recent += `\n[${t('gagal start: {error}', { error: e.message })}]`;
      entry.exitCode = -1;
    });
    this.procs.set(id, entry);
    return entry;
  }

  /** Output produced since the last call. */
  takeRecent(entry) {
    const text = entry.recent;
    entry.recent = '';
    return cleanClixml(text).replace(/\r\n/g, '\n');
  }

  stop(id) {
    const e = this.procs.get(id);
    if (!e) return false;
    killTree(e.pid);
    return true;
  }

  list() {
    return [...this.procs.values()].map((e) => ({
      id: e.id,
      pid: e.pid,
      command: e.command,
      running: e.exitCode === null,
      exitCode: e.exitCode,
    }));
  }

  killAll() {
    for (const e of this.procs.values()) if (e.exitCode === null) killTree(e.pid);
  }
}

const runCommand = {
  name: 'run_command',
  kind: 'exec',
  get label() {
    return t('Terminal');
  },
  description:
    'Run a shell command on the user\'s Windows computer and return its output and exit code. ' +
    'The default shell is PowerShell. Commands run non-interactively (no stdin), starting in the working folder. ' +
    'Use background=true for servers/watchers that keep running; check them later with background_process.',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'The command to run.' },
      cwd: { type: 'string', description: 'Optional folder to run in, relative to the working folder.' },
      timeout_seconds: { type: 'number', description: 'Max seconds to wait (default 120, max 600). Ignored when background=true.' },
      background: { type: 'boolean', description: 'Start as a background process and return immediately.' },
    },
    required: ['command'],
  },
  summarize: (a) => String(a.command || ''),
  async execute(args, ctx) {
    const command = String(args.command || '').trim();
    if (!command) throw new Error(t('Parameter "{name}" wajib diisi.', { name: 'command' }));
    const cwd = resolveCwd(args, ctx);

    if (args.background) {
      const entry = ctx.processes.start(command, cwd, ctx.settings.shell || 'powershell');
      // Give it a moment to print its first lines (or fail fast).
      const until = Date.now() + 4000;
      while (Date.now() < until && entry.exitCode === null) {
        await new Promise((r) => setTimeout(r, 250));
        if (ctx.signal?.aborted) break;
      }
      const early = truncateMiddle(ctx.processes.takeRecent(entry).trim() || t('(belum ada output)'), 8000);
      const state = entry.exitCode === null ? t('masih berjalan') : t('sudah berhenti (exit code {code})', { code: entry.exitCode });
      return {
        ok: entry.exitCode === null || entry.exitCode === 0,
        output: `${t('Proses latar belakang id={id} (pid {pid}) {state}.', { id: entry.id, pid: entry.pid, state })}\n${t('Output awal:')}\n${early}`,
      };
    }

    const timeout = Math.min(Math.max(Number(args.timeout_seconds) || 120, 1), 600) * 1000;
    try {
      return await runForeground(command, cwd, ctx, timeout);
    } catch (e) {
      if (isAbort(e, ctx.signal)) throw e;
      return { ok: false, output: `Error: ${e.message}` };
    }
  },
};

const backgroundProcess = {
  name: 'background_process',
  kind: 'read',
  get label() {
    return t('Proses latar');
  },
  description:
    'Manage processes started with run_command background=true. action "list" shows them, ' +
    '"output" returns new output since the last check, "stop" ends the process.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['list', 'output', 'stop'] },
      id: { type: 'string', description: 'Process id such as "bg1" (for output/stop).' },
    },
    required: ['action'],
  },
  summarize: (a) => `${a.action}${a.id ? ' ' + a.id : ''}`,
  async execute(args, ctx) {
    const pm = ctx.processes;
    if (args.action === 'list') {
      const list = pm.list();
      if (!list.length) return { output: t('Tidak ada proses latar belakang.') };
      return {
        output: list
          .map((p) => `${p.id} pid=${p.pid} ${p.running ? t('berjalan') : t('berhenti (exit {code})', { code: p.exitCode })}: ${p.command}`)
          .join('\n'),
      };
    }
    const entry = pm.procs.get(String(args.id || ''));
    if (!entry) throw new Error(t('Proses "{id}" tidak ditemukan. Gunakan action "list".', { id: args.id }));
    if (args.action === 'stop') {
      pm.stop(entry.id);
      return { output: t('Proses {id} dihentikan.', { id: entry.id }) };
    }
    const text = pm.takeRecent(entry).trim();
    const state = entry.exitCode === null ? t('masih berjalan') : t('berhenti (exit code {code})', { code: entry.exitCode });
    return { output: `${t('Proses {id} {state}.', { id: entry.id, state })}\n${truncateMiddle(text || t('(tidak ada output baru)'), MODEL_OUTPUT_LIMIT)}` };
  },
};

module.exports = { runCommand, backgroundProcess, ProcessManager, shellLabel, SHELLS, killTree };
