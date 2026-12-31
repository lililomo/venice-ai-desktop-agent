'use strict';

/**
 * Structural checks for images before they go to the model. One damaged image makes the
 * API refuse the whole request, and because history is sent again on every call, the chat
 * would be stuck for good.
 */

const zlib = require('zlib');

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function checkPng(buf) {
  let pos = 8;
  let header = false;
  let data = false;
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    const end = pos + 12 + len;
    if (end > buf.length) return false;
    if (zlib.crc32(buf.subarray(pos + 4, pos + 8 + len)) !== buf.readUInt32BE(pos + 8 + len)) return false;
    if (type === 'IHDR') header = len === 13 && buf.readUInt32BE(pos + 8) > 0 && buf.readUInt32BE(pos + 12) > 0;
    else if (type === 'IDAT') data = true;
    else if (type === 'IEND') return header && data;
    pos = end;
  }
  return false;
}

/**
 * Returns { ok: true, mime } or { ok: false, reason } with reason
 * 'text-encoded' (binary output that went through a text redirection), 'damaged' or 'unknown'.
 */
function inspectImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return { ok: false, reason: 'damaged' };
  if (buf.subarray(0, 8).equals(PNG_SIG)) return checkPng(buf) ? { ok: true, mime: 'image/png' } : { ok: false, reason: 'damaged' };
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return buf.lastIndexOf(Buffer.from([0xff, 0xd9])) > 2 ? { ok: true, mime: 'image/jpeg' } : { ok: false, reason: 'damaged' };
  }
  const head = buf.toString('latin1', 0, 6);
  if (head === 'GIF87a' || head === 'GIF89a') return buf.length > 13 ? { ok: true, mime: 'image/gif' } : { ok: false, reason: 'damaged' };
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') {
    return buf.readUInt32LE(4) + 8 <= buf.length + 1 ? { ok: true, mime: 'image/webp' } : { ok: false, reason: 'damaged' };
  }
  // PowerShell's ">" writes UTF-16 (FF FE) and turns bytes it cannot map into U+FFFD; other
  // text conversions leave EF BF BD ("replacement character") where the first byte was.
  if ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xef && buf[1] === 0xbf && buf[2] === 0xbd)) return { ok: false, reason: 'text-encoded' };
  return { ok: false, reason: 'unknown' };
}

/** Same check for a data: URL. Anything that is not a base64 data URL is left alone. */
function dataUrlOk(url) {
  const m = /^data:([^;,]+);base64,/.exec(String(url || ''));
  if (!m) return true;
  return inspectImage(Buffer.from(url.slice(m[0].length), 'base64')).ok;
}

module.exports = { inspectImage, dataUrlOk };
