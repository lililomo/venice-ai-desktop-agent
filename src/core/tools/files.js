'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const fg = require('fast-glob');
const { resolvePath, relDisplay, formatBytes, truncateEnd } = require('../util');

const DEFAULT_IGNORE = ['**/node_modules/**', '**/.git/**', '**/dist/**', '**/build/**', '**/.next/**', '**/__pycache__/**', '**/.venv/**', '**/venv/**'];
const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

function looksBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

async function statOrThrow(full, shown) {
  try {
    return await fsp.stat(full);
  } catch {
    throw new Error(`Tidak ditemukan: ${shown}`);
  }
}

function toGlob(p) {
  return String(p).replace(/\\/g, '/');
}

const readFile = {
  name: 'read_file',
  kind: 'read',
  label: 'Baca file',
  description:
    'Read a text file and return it with line numbers. Use offset/limit for large files. ' +
    'Image files are returned as images when the model supports vision.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path, relative to the working folder or absolute.' },
      offset: { type: 'number', description: 'First line to read (1-based). Default 1.' },
      limit: { type: 'number', description: 'Max number of lines. Default 2000.' },
    },
    required: ['path'],
  },
  paths: (a, workdir) => [resolvePath(a.path, workdir)],
  summarize: (a) => String(a.path || ''),
  async execute(args, ctx) {
    const full = resolvePath(args.path, ctx.workdir);
    const shown = relDisplay(full, ctx.workdir);
    const st = await statOrThrow(full, shown);
    if (st.isDirectory()) throw new Error(`${shown} adalah folder. Gunakan list_files.`);

    const ext = path.extname(full).toLowerCase();
    if (IMAGE_TYPES[ext]) {
      if (st.size > 5 * 1024 * 1024) return { output: `Gambar ${shown} terlalu besar (${formatBytes(st.size)}).` };
      const base64 = (await fsp.readFile(full)).toString('base64');
      return {
        output: `Gambar ${shown} (${formatBytes(st.size)}).` + (ctx.model?.vision ? '' : ' Model ini tidak mendukung gambar, jadi isinya tidak bisa dilihat.'),
        image: { base64, mime: IMAGE_TYPES[ext] },
      };
    }
    if (st.size > 25 * 1024 * 1024) throw new Error(`${shown} terlalu besar (${formatBytes(st.size)}). Gunakan search_files atau run_command untuk melihat sebagian.`);

    const buf = await fsp.readFile(full);
    if (looksBinary(buf)) return { output: `${shown} adalah file biner (${formatBytes(st.size)}), tidak bisa dibaca sebagai teks.` };

    const text = buf.toString('utf8').replace(/^﻿/, '');
    const lines = text.split(/\r?\n/);
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    const start = Math.max(1, Math.floor(Number(args.offset) || 1));
    const limit = Math.max(1, Math.floor(Number(args.limit) || 2000));
    const slice = lines.slice(start - 1, start - 1 + limit);
    const width = String(start + slice.length).length;
    let body = slice
      .map((l, i) => `${String(start + i).padStart(width, ' ')}\t${l.length > 2000 ? l.slice(0, 2000) + ' …[baris dipotong]' : l}`)
      .join('\n');
    if (!text.length) body = '(file kosong)';
    const end = start + slice.length - 1;
    const header = start > 1 || end < lines.length ? `[${shown}: baris ${start}-${end} dari ${lines.length}]\n` : `[${shown}: ${lines.length} baris]\n`;
    return { output: header + truncateEnd(body, 100000) };
  },
};

const writeFile = {
  name: 'write_file',
  kind: 'edit',
  label: 'Tulis file',
  description: 'Create a new file or completely overwrite an existing one. Parent folders are created automatically. Prefer edit_file for small changes to existing files.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path, relative to the working folder or absolute.' },
      content: { type: 'string', description: 'The full content of the file.' },
    },
    required: ['path', 'content'],
  },
  paths: (a, workdir) => [resolvePath(a.path, workdir)],
  summarize: (a) => String(a.path || ''),
  async execute(args, ctx) {
    if (typeof args.content !== 'string') throw new Error('Parameter "content" wajib berupa teks.');
    const full = resolvePath(args.path, ctx.workdir);
    const shown = relDisplay(full, ctx.workdir);
    let existed = false;
    try {
      const st = await fsp.stat(full);
      if (st.isDirectory()) throw new Error(`${shown} adalah folder.`);
      existed = true;
    } catch (e) {
      if (e.message.includes('folder')) throw e;
    }
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, args.content, 'utf8');
    const lineCount = args.content ? args.content.split(/\r?\n/).length : 0;
    return {
      output: `${existed ? 'Menimpa' : 'Membuat'} ${shown} (${lineCount} baris, ${formatBytes(Buffer.byteLength(args.content))}).`,
      display: { kind: 'write', path: shown, existed, preview: args.content.split(/\r?\n/).slice(0, 60).join('\n'), lines: lineCount },
    };
  },
};

function countOccurrences(hay, needle) {
  if (!needle) return 0;
  let n = 0;
  let i = 0;
  while ((i = hay.indexOf(needle, i)) !== -1) {
    n++;
    i += needle.length;
  }
  return n;
}

const editFile = {
  name: 'edit_file',
  kind: 'edit',
  label: 'Edit file',
  description:
    'Replace an exact piece of text in a file. old_string must match the file exactly (including indentation) ' +
    'and must be unique unless replace_all is true. Read the file first.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path, relative to the working folder or absolute.' },
      old_string: { type: 'string', description: 'Exact text to replace.' },
      new_string: { type: 'string', description: 'Replacement text.' },
      replace_all: { type: 'boolean', description: 'Replace every occurrence (default false).' },
    },
    required: ['path', 'old_string', 'new_string'],
  },
  paths: (a, workdir) => [resolvePath(a.path, workdir)],
  summarize: (a) => String(a.path || ''),
  async execute(args, ctx) {
    const full = resolvePath(args.path, ctx.workdir);
    const shown = relDisplay(full, ctx.workdir);
    if (typeof args.old_string !== 'string' || typeof args.new_string !== 'string') {
      throw new Error('old_string dan new_string wajib berupa teks.');
    }
    if (!args.old_string) throw new Error('old_string tidak boleh kosong. Untuk file baru gunakan write_file.');
    if (args.old_string === args.new_string) throw new Error('old_string dan new_string sama; tidak ada yang diubah.');
    await statOrThrow(full, shown);
    const content = (await fsp.readFile(full, 'utf8'));

    let oldS = args.old_string;
    let newS = args.new_string;
    if (!content.includes(oldS) && content.includes('\r\n')) {
      oldS = oldS.replace(/\r?\n/g, '\r\n');
      newS = newS.replace(/\r?\n/g, '\r\n');
    }
    const count = countOccurrences(content, oldS);
    if (count === 0) {
      throw new Error(`old_string tidak ditemukan di ${shown}. Baca ulang file dan salin teksnya persis (termasuk spasi/indentasi).`);
    }
    if (count > 1 && !args.replace_all) {
      throw new Error(`old_string muncul ${count} kali di ${shown}. Tambahkan konteks agar unik, atau set replace_all=true.`);
    }
    const idx = content.indexOf(oldS);
    const updated = args.replace_all ? content.split(oldS).join(newS) : content.slice(0, idx) + newS + content.slice(idx + oldS.length);
    await fsp.writeFile(full, updated, 'utf8');
    const line = content.slice(0, idx).split('\n').length;
    return {
      output: `Mengedit ${shown}: ${args.replace_all ? count : 1} penggantian (mulai baris ${line}).`,
      display: {
        kind: 'diff',
        path: shown,
        line,
        removed: args.old_string.split(/\r?\n/).slice(0, 80).join('\n'),
        added: args.new_string.split(/\r?\n/).slice(0, 80).join('\n'),
      },
    };
  },
};

const listFiles = {
  name: 'list_files',
  kind: 'read',
  label: 'Daftar file',
  description:
    'List files. Without pattern: list the entries of one folder. With a glob pattern (e.g. "**/*.ts", "src/**/*.css"): ' +
    'find matching files recursively. node_modules, .git, dist and build are skipped.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Folder to list or search in (default: working folder).' },
      pattern: { type: 'string', description: 'Optional glob pattern.' },
    },
  },
  paths: (a, workdir) => [resolvePath(a.path || '.', workdir)],
  summarize: (a) => [a.pattern, a.path].filter(Boolean).join(' di ') || '.',
  async execute(args, ctx) {
    const dir = resolvePath(args.path || '.', ctx.workdir);
    const shown = relDisplay(dir, ctx.workdir);
    const st = await statOrThrow(dir, shown);
    if (!st.isDirectory()) throw new Error(`${shown} bukan folder.`);

    if (!args.pattern) {
      const entries = await fsp.readdir(dir, { withFileTypes: true });
      entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
      const lines = [];
      for (const e of entries.slice(0, 500)) {
        if (e.isDirectory()) lines.push(`${e.name}/`);
        else {
          let size = '';
          try {
            size = formatBytes((await fsp.stat(path.join(dir, e.name))).size);
          } catch {
            /* ignore */
          }
          lines.push(`${e.name}${size ? `  (${size})` : ''}`);
        }
      }
      if (entries.length > 500) lines.push(`... dan ${entries.length - 500} lainnya`);
      return { output: `Isi ${shown} (${entries.length} entri):\n${lines.join('\n') || '(kosong)'}` };
    }

    const matches = await fg(toGlob(args.pattern), {
      cwd: dir,
      dot: true,
      onlyFiles: true,
      ignore: DEFAULT_IGNORE,
      suppressErrors: true,
      followSymbolicLinks: false,
    });
    matches.sort();
    const shownList = matches.slice(0, 500);
    let out = shownList.join('\n') || '(tidak ada file yang cocok)';
    if (matches.length > 500) out += `\n... dan ${matches.length - 500} lainnya (persempit pola)`;
    return { output: `${matches.length} file cocok dengan "${args.pattern}" di ${shown}:\n${out}` };
  },
};

const searchFiles = {
  name: 'search_files',
  kind: 'read',
  label: 'Cari di file',
  description:
    'Search file contents with a regular expression (JavaScript syntax). Returns matching lines as path:line: text. ' +
    'Use glob to limit which files are searched (e.g. "**/*.py").',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Regular expression to search for.' },
      path: { type: 'string', description: 'Folder or file to search (default: working folder).' },
      glob: { type: 'string', description: 'Glob for files to include (default "**/*").' },
      ignore_case: { type: 'boolean', description: 'Case-insensitive search.' },
      max_results: { type: 'number', description: 'Max matching lines (default 100).' },
    },
    required: ['pattern'],
  },
  paths: (a, workdir) => [resolvePath(a.path || '.', workdir)],
  summarize: (a) => `"${a.pattern}"${a.glob ? ` (${a.glob})` : ''}`,
  async execute(args, ctx) {
    const pattern = String(args.pattern || '');
    if (!pattern) throw new Error('Parameter "pattern" wajib diisi.');
    const flags = args.ignore_case ? 'i' : '';
    let re;
    try {
      re = new RegExp(pattern, flags);
    } catch {
      re = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
    }
    const max = Math.min(Math.max(Number(args.max_results) || 100, 1), 1000);
    const target = resolvePath(args.path || '.', ctx.workdir);
    const st = await statOrThrow(target, relDisplay(target, ctx.workdir));

    let files;
    let base;
    if (st.isFile()) {
      files = [path.basename(target)];
      base = path.dirname(target);
    } else {
      base = target;
      files = await fg(toGlob(args.glob || '**/*'), {
        cwd: base,
        dot: false,
        onlyFiles: true,
        ignore: DEFAULT_IGNORE,
        suppressErrors: true,
        followSymbolicLinks: false,
      });
      files.sort();
      files = files.slice(0, 20000);
    }

    const results = [];
    let filesWithHits = 0;
    for (const rel of files) {
      if (ctx.signal?.aborted) break;
      const full = path.join(base, rel);
      let buf;
      try {
        const s = await fsp.stat(full);
        if (s.size > 2 * 1024 * 1024) continue;
        buf = await fsp.readFile(full);
      } catch {
        continue;
      }
      if (looksBinary(buf)) continue;
      const lines = buf.toString('utf8').split(/\r?\n/);
      let hit = false;
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i])) {
          hit = true;
          const shownPath = relDisplay(full, ctx.workdir).replace(/\\/g, '/');
          results.push(`${shownPath}:${i + 1}: ${lines[i].trim().slice(0, 300)}`);
          if (results.length >= max) break;
        }
      }
      if (hit) filesWithHits++;
      if (results.length >= max) break;
    }
    if (!results.length) return { output: `Tidak ada hasil untuk /${pattern}/${flags} (${files.length} file diperiksa).` };
    const more = results.length >= max ? `\n(dibatasi ${max} hasil; persempit pencarian untuk melihat lebih banyak)` : '';
    return { output: `${results.length} baris cocok di ${filesWithHits} file:\n${results.join('\n')}${more}` };
  },
};

module.exports = { readFile, writeFile, editFile, listFiles, searchFiles };
