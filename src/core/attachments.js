'use strict';

/**
 * Files the user attaches to a message (picked, pasted or dropped).
 * Images go to the model as images when it supports vision; small text files are
 * included in the message; anything else is passed as a path the agent can open with its tools.
 */

const fs = require('fs');
const path = require('path');
const { newId } = require('./util');

const MAX_ATTACHMENTS = 10;
const MAX_UPLOAD_BYTES = 30 * 1024 * 1024; // bytes sent from the window (pasted data or a resized image)
const INLINE_MAX_BYTES = 256 * 1024; // text files up to this size are included in the message
const INLINE_MAX_CHARS = 60000;
const INLINE_TOTAL_CHARS = 150000;
const IMAGE_KEEP_MESSAGES = 3; // user messages whose images are still sent as images
const IMAGE_SIZE_ESTIMATE = 4000; // characters an image counts as when trimming history

const IMAGE_EXT = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp' };
const BINARY_EXT = new Set(
  (
    '.pdf .doc .docx .xls .xlsx .ppt .pptx .odt .ods .zip .7z .rar .gz .tgz .tar .bz2 .xz .exe .dll .msi .bin .iso .img ' +
    '.mp3 .wav .flac .ogg .m4a .mp4 .mkv .mov .avi .webm .ico .tif .tiff .psd .ttf .otf .woff .woff2 .class .jar .pyc .o .so .dylib .sqlite .db'
  ).split(' '),
);

function fmtBytes(n) {
  if (!(n >= 0)) return '?';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function safeName(name, fallback) {
  const base = String(name || '').split(/[\\/]/).pop().replace(/[<>:"|?*\x00-\x1f]/g, '_').trim();
  return (base || fallback).slice(0, 120);
}

function toBuffer(data) {
  if (!data) return null;
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

/** Text if it has no NUL bytes and decodes as UTF-8 (or has a UTF-16 byte order mark). */
function decodeText(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.slice(2).toString('utf16le');
  const head = buf.subarray(0, 8192);
  if (head.includes(0)) return null;
  const text = buf.toString('utf8').replace(/^﻿/, '');
  const bad = (text.match(/�/g) || []).length;
  return bad > Math.max(2, text.length * 0.005) ? null : text;
}

function isImageName(name, mime) {
  return /^image\/(png|jpeg|gif|webp|bmp)$/i.test(mime || '') || !!IMAGE_EXT[path.extname(String(name || '')).toLowerCase()];
}

/**
 * Turns what the window sent into stored attachment records.
 * input: [{ name, path?, mime?, size?, data?, thumb?, width?, height? }]
 * Pasted data and resized images are written to `dir`.
 */
function storeAttachments(input, dir) {
  const list = Array.isArray(input) ? input.slice(0, MAX_ATTACHMENTS) : [];
  const out = [];
  let inlineLeft = INLINE_TOTAL_CHARS;
  for (const a of list) {
    const id = newId('a');
    const name = safeName(a.name || (a.path && path.basename(a.path)), 'file');
    const data = toBuffer(a.data);
    if (data && data.length > MAX_UPLOAD_BYTES) throw new Error(`"${name}" is larger than ${fmtBytes(MAX_UPLOAD_BYTES)}.`);
    const original = typeof a.path === 'string' && a.path && fs.existsSync(a.path) ? a.path : '';
    const rec = { id, name, kind: 'file', path: original, size: Number(a.size) || (data ? data.length : 0) };

    let stat = null;
    if (original) {
      try {
        stat = fs.statSync(original);
      } catch {
        stat = null;
      }
    }
    if (stat && stat.isDirectory()) {
      rec.kind = 'folder';
      rec.size = 0;
      out.push(rec);
      continue;
    }
    if (stat) rec.size = stat.size;

    const saveCopy = (buf, fileName) => {
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${id}-${fileName}`);
      fs.writeFileSync(file, buf);
      return file;
    };

    if (isImageName(name, a.mime) && data) {
      // `data` is the copy the window resized for the model.
      rec.kind = 'image';
      rec.mime = /^image\/(png|jpeg)$/i.test(a.mime || '') ? a.mime.toLowerCase() : 'image/png';
      const ext = rec.mime === 'image/jpeg' ? '.jpg' : '.png';
      rec.imageFile = saveCopy(data, `${path.basename(name, path.extname(name)) || 'image'}${ext}`);
      if (!rec.path) rec.path = rec.imageFile;
      if (a.width && a.height) {
        rec.width = Math.round(a.width);
        rec.height = Math.round(a.height);
      }
      if (typeof a.thumb === 'string' && /^data:image\/(jpeg|png);base64,/.test(a.thumb) && a.thumb.length < 200000) rec.thumb = a.thumb;
      out.push(rec);
      continue;
    }

    if (!rec.path) {
      if (!data) throw new Error(`"${name}" could not be read.`);
      rec.path = saveCopy(data, name);
      rec.size = data.length;
    }

    const ext = path.extname(name).toLowerCase();
    if (!BINARY_EXT.has(ext) && rec.size <= INLINE_MAX_BYTES && inlineLeft > 0) {
      let buf = data;
      if (!buf) {
        try {
          buf = fs.readFileSync(rec.path);
        } catch {
          buf = null;
        }
      }
      const text = buf ? decodeText(buf) : null;
      if (text !== null) {
        rec.kind = 'text';
        const max = Math.min(INLINE_MAX_CHARS, inlineLeft);
        rec.text = text.length > max ? text.slice(0, max) : text;
        rec.truncated = text.length > max;
        inlineLeft -= rec.text.length;
      }
    }
    out.push(rec);
  }
  return out;
}

/** The text the model gets for a user message with attachments. */
function composeUserText(userText, records) {
  const text = String(userText || '').trim();
  if (!records || !records.length) return text;
  const lines = ['[Attached by the user]'];
  const blocks = [];
  for (const r of records) {
    if (r.kind === 'image') {
      const dims = r.width && r.height ? `, ${r.width}x${r.height}` : '';
      lines.push(`- Image "${r.name}"${dims}, saved at ${r.path}.`);
    } else if (r.kind === 'text') {
      lines.push(`- Text file "${r.name}" (${fmtBytes(r.size)}) at ${r.path}. Contents${r.truncated ? ' (truncated; read the file for the rest)' : ''} below.`);
      blocks.push(`<file name="${r.name}" path="${r.path}">\n${r.text}\n</file>`);
    } else if (r.kind === 'folder') {
      lines.push(`- Folder at ${r.path}. Use your tools to look inside it.`);
    } else {
      lines.push(`- File "${r.name}" (${fmtBytes(r.size)}) at ${r.path}. Not included in this message; use your tools to read it if needed.`);
    }
  }
  return [text, lines.join('\n'), ...blocks].filter(Boolean).join('\n\n');
}

/** What the window shows for each attachment (no file contents). */
function attachmentsForUi(records) {
  return records.map((r) => {
    const o = { id: r.id, kind: r.kind, name: r.name, path: r.path, size: r.size };
    if (r.thumb) o.thumb = r.thumb;
    if (r.width) o.width = r.width;
    if (r.height) o.height = r.height;
    return o;
  });
}

/** What the session keeps next to the message, to rebuild image parts on each call. */
function imageRefs(records) {
  return records.filter((r) => r.kind === 'image' && r.imageFile).map((r) => ({ file: r.imageFile, mime: r.mime, name: r.name }));
}

/**
 * Adds image parts to the newest user messages that carry attached images.
 * Messages are copies (from prepareMessages); `_images` holds the stored files.
 */
function expandImages(msgs, { vision } = {}) {
  let keep = IMAGE_KEEP_MESSAGES;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    const refs = m._images;
    if (!Array.isArray(refs) || !refs.length || typeof m.content !== 'string') continue;
    if (vision === false) {
      m.content += '\n[The current model cannot view images; only the file paths above are available.]';
      continue;
    }
    if (keep <= 0) {
      m.content += '\n[Older attached image(s) are no longer shown; the files are still at the paths above.]';
      continue;
    }
    const parts = [];
    for (const ref of refs) {
      try {
        const b64 = fs.readFileSync(ref.file).toString('base64');
        parts.push({ type: 'image_url', image_url: { url: `data:${ref.mime || 'image/png'};base64,${b64}` } });
      } catch {
        m.content += `\n[Attached image "${ref.name}" is no longer available.]`;
      }
    }
    if (parts.length) {
      m.content = [{ type: 'text', text: m.content }, ...parts];
      keep--;
    }
  }
  return msgs;
}

function removeSessionAttachments(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* already gone */
  }
}

module.exports = {
  MAX_ATTACHMENTS,
  MAX_UPLOAD_BYTES,
  IMAGE_SIZE_ESTIMATE,
  storeAttachments,
  composeUserText,
  attachmentsForUi,
  imageRefs,
  expandImages,
  removeSessionAttachments,
  fmtBytes,
  decodeText,
};
