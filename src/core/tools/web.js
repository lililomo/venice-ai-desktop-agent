'use strict';

const { truncateEnd } = require('../util');
const { t } = require('../../shared/i18n');

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', reg: '®', hellip: '…', mdash: '—', ndash: '–', laquo: '«', raquo: '»' };

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try {
        return String.fromCodePoint(code);
      } catch {
        return m;
      }
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

function htmlToText(html) {
  let s = html;
  const title = (s.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1];
  s = s.replace(/<!--[\s\S]*?-->/g, '');
  s = s.replace(/<(script|style|noscript|svg|template|iframe|head)[\s\S]*?<\/\1>/gi, '');
  s = s.replace(/<h([1-6])[^>]*>/gi, (_m, n) => '\n\n' + '#'.repeat(Number(n)) + ' ');
  s = s.replace(/<li[^>]*>/gi, '\n- ');
  s = s.replace(/<(br|hr)\s*\/?>/gi, '\n');
  s = s.replace(/<\/(p|div|section|article|header|footer|main|nav|aside|h[1-6]|ul|ol|table|tr|blockquote|pre|form)>/gi, '\n');
  s = s.replace(/<(td|th)[^>]*>/gi, ' | ');
  s = s.replace(/<[^>]+>/g, '');
  s = decodeEntities(s);
  s = s
    .split('\n')
    .map((l) => l.replace(/[ \t ]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { title: title ? decodeEntities(title.trim()) : '', text: s };
}

const webFetch = {
  name: 'web_fetch',
  kind: 'network',
  get label() {
    return t('Ambil halaman web');
  },
  description:
    'Download a web page (or JSON/text URL) and return its readable text. Faster than the browser for simply reading a page. ' +
    'Does not run JavaScript; use browser_navigate for pages that need it.',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'http(s) URL to fetch.' },
      max_chars: { type: 'number', description: 'Max characters to return (default 20000).' },
    },
    required: ['url'],
  },
  summarize: (a) => String(a.url || ''),
  async execute(args, ctx) {
    let url = String(args.url || '').trim();
    if (!url) throw new Error(t('Parameter "{name}" wajib diisi.', { name: 'url' }));
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
    const max = Math.min(Math.max(Number(args.max_chars) || 20000, 1000), 100000);
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000);
    const res = await fetch(url, {
      signal,
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) VeniceAgent/0.1',
        Accept: 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.5',
      },
    });
    const type = res.headers.get('content-type') || '';
    const head = `URL: ${res.url}\nStatus: ${res.status} ${res.statusText}\nContent-Type: ${type}\n`;
    if (!/text|json|xml|javascript/i.test(type) && type) {
      return { ok: res.ok, output: `${head}\n${t('Tipe konten ini tidak bisa ditampilkan sebagai teks.')}` };
    }
    const body = await res.text();
    if (/html/i.test(type) || /^\s*<(!doctype|html)/i.test(body)) {
      const { title, text } = htmlToText(body);
      return { ok: res.ok, output: `${head}${title ? `${t('Judul: {title}', { title })}\n` : ''}\n${truncateEnd(text, max)}` };
    }
    return { ok: res.ok, output: `${head}\n${truncateEnd(body, max)}` };
  },
};

module.exports = { webFetch, htmlToText };
