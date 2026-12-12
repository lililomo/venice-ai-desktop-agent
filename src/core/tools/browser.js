'use strict';

const { truncateEnd } = require('../util');
const { t } = require('../../shared/i18n');

let chromium = null;
function getChromium() {
  if (!chromium) chromium = require('playwright-core').chromium;
  return chromium;
}

/**
 * Runs inside the page. Tags visible interactive elements with data-va-ref="N"
 * so later clicks/typing can target them, and returns a text description.
 */
function pageSnapshotScript(opts) {
  const { maxElements, maxText } = opts;
  // Runs in the page, so the translated words are passed in.
  const words = opts.words || { checked: 'dicentang', unchecked: 'tidak dicentang', hidden: 'tersembunyi', disabled: 'nonaktif', offscreen: 'di luar layar' };
  document.querySelectorAll('[data-va-ref]').forEach((e) => e.removeAttribute('data-va-ref'));
  const selector = [
    'a[href]', 'button', 'input:not([type=hidden])', 'select', 'textarea', 'summary', 'label[for]',
    '[role=button]', '[role=link]', '[role=checkbox]', '[role=radio]', '[role=tab]', '[role=menuitem]',
    '[role=option]', '[role=switch]', '[role=combobox]', '[role=textbox]', '[role=searchbox]',
    '[contenteditable=""]', '[contenteditable="true"]', '[onclick]',
  ].join(',');
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const out = [];
  let n = 0;
  for (const el of document.querySelectorAll(selector)) {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    const st = getComputedStyle(el);
    if (st.visibility === 'hidden' || st.display === 'none' || Number(st.opacity) === 0) continue;
    n++;
    el.setAttribute('data-va-ref', String(n));
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role');
    let kind = role || tag;
    if (tag === 'input') kind = `input[${el.type || 'text'}]`;
    if (tag === 'a') kind = 'link';
    let label =
      el.getAttribute('aria-label') ||
      (el.labels && el.labels[0] && el.labels[0].innerText) ||
      el.getAttribute('placeholder') ||
      el.getAttribute('title') ||
      el.getAttribute('alt') ||
      (tag === 'input' || tag === 'textarea' ? '' : el.innerText) ||
      (el.querySelector('img[alt]') && el.querySelector('img[alt]').getAttribute('alt')) ||
      el.getAttribute('name') ||
      '';
    label = clean(label).slice(0, 80);
    let extra = '';
    if (tag === 'input' || tag === 'textarea') {
      if (el.type === 'checkbox' || el.type === 'radio') extra += el.checked ? ` [${words.checked}]` : ` [${words.unchecked}]`;
      else if (el.type === 'password') extra += el.value ? ` value=(${words.hidden})` : '';
      else if (el.value) extra += ` value="${clean(el.value).slice(0, 60)}"`;
    }
    if (tag === 'select') {
      const opt = el.options[el.selectedIndex];
      extra += ` selected="${clean(opt && opt.text)}" options=[${Array.from(el.options).slice(0, 15).map((o) => clean(o.text)).join(' | ')}]`;
    }
    if (tag === 'a') {
      const href = el.getAttribute('href') || '';
      if (href && !href.startsWith('javascript:')) extra += ` -> ${href.slice(0, 100)}`;
    }
    if (el.disabled) extra += ` (${words.disabled})`;
    const offscreen = r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw;
    out.push(`[${n}] ${kind} "${label}"${extra}${offscreen ? ` (${words.offscreen})` : ''}`);
    if (n >= maxElements) break;
  }
  const text = clean(document.body ? document.body.innerText.replace(/\n{2,}/g, '\n') : '');
  return {
    url: location.href,
    title: document.title,
    elements: out,
    text: text.slice(0, maxText),
    textLength: text.length,
    scroll: `${Math.round(window.scrollY)}/${Math.max(0, document.documentElement.scrollHeight - vh)}`,
  };
}

class BrowserManager {
  constructor({ getSettings, profileDir }) {
    this.getSettings = getSettings;
    this.profileDir = profileDir;
    this.context = null;
    this.active = null;
    this.dialogs = [];
    this.launching = null;
  }

  async ensure() {
    if (this.context) return;
    if (this.launching) return this.launching;
    this.launching = (async () => {
      const s = this.getSettings();
      const opts = {
        headless: !!s.browserHeadless,
        viewport: { width: 1280, height: 800 },
        acceptDownloads: true,
      };
      if (s.browserPath) opts.executablePath = s.browserPath;
      else opts.channel = s.browserChannel || 'msedge';
      try {
        this.context = await getChromium().launchPersistentContext(this.profileDir, opts);
      } catch (e) {
        const which = s.browserPath || (opts.channel === 'chrome' ? 'Google Chrome' : 'Microsoft Edge');
        throw new Error(t('Gagal membuka browser ({browser}): {error}. Cek pilihan browser di Pengaturan.', { browser: which, error: e.message.split('\n')[0] }));
      }
      this.context.on('close', () => {
        this.context = null;
        this.active = null;
      });
      this.context.on('page', (p) => this.attachPage(p));
      for (const p of this.context.pages()) this.attachPage(p);
      this.active = this.context.pages()[0] || (await this.context.newPage());
    })();
    try {
      await this.launching;
    } finally {
      this.launching = null;
    }
  }

  attachPage(page) {
    if (page.__vaAttached) return;
    page.__vaAttached = true;
    page.on('dialog', async (d) => {
      this.dialogs.push(`${d.type()}: ${d.message()}`);
      try {
        if (d.type() === 'beforeunload') await d.accept();
        else await d.dismiss();
      } catch {
        /* closed */
      }
    });
    page.on('close', () => {
      if (this.active === page) {
        const pages = this.context ? this.context.pages() : [];
        this.active = pages[pages.length - 1] || null;
      }
    });
  }

  async page() {
    await this.ensure();
    if (!this.active || this.active.isClosed()) {
      const pages = this.context.pages();
      this.active = pages[pages.length - 1] || (await this.context.newPage());
    }
    return this.active;
  }

  takeDialogs() {
    const d = this.dialogs;
    this.dialogs = [];
    return d.length ? `\n${t('Dialog yang muncul (otomatis ditutup): {dialogs}', { dialogs: d.join(' ; ') })}` : '';
  }

  async close() {
    const ctx = this.context;
    this.context = null;
    this.active = null;
    if (ctx) await ctx.close().catch(() => {});
  }
}

async function settle(page) {
  await page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 2500 }).catch(() => {});
}

function snapshotWords() {
  return {
    checked: t('dicentang'),
    unchecked: t('tidak dicentang'),
    hidden: t('tersembunyi'),
    disabled: t('nonaktif'),
    offscreen: t('di luar layar'),
  };
}

async function snapshot(page, { maxElements = 250, maxText = 12000 } = {}) {
  const opts = { maxElements, maxText, words: snapshotWords() };
  try {
    return await page.evaluate(pageSnapshotScript, opts);
  } catch (e) {
    // Navigation in progress; wait once and retry.
    await settle(page);
    return page.evaluate(pageSnapshotScript, opts);
  }
}

function formatSnapshot(s, { includeText = true } = {}) {
  let out = `URL: ${s.url}\n${t('Judul: {title}', { title: s.title || t('(tanpa judul)') })}\nScroll: ${s.scroll}\n`;
  if (includeText) {
    const count = s.textLength > s.text.length ? ` ${t('({shown} dari {total} karakter)', { shown: s.text.length, total: s.textLength })}` : '';
    out += `\n${t('## Teks halaman')}${count}\n${s.text || t('(kosong)')}\n`;
  }
  out += `\n${t('## Elemen interaktif (pakai nomor ref untuk browser_click / browser_type)')}\n${s.elements.join('\n') || t('(tidak ada)')}`;
  return out;
}

async function briefState(page, browser) {
  await settle(page);
  const s = await snapshot(page, { maxElements: 120, maxText: 0 });
  return formatSnapshot(s, { includeText: false }) + browser.takeDialogs();
}

function locate(page, args) {
  if (args.ref !== undefined && args.ref !== null && String(args.ref) !== '') {
    return page.locator(`[data-va-ref="${String(args.ref).replace(/[^0-9]/g, '')}"]`);
  }
  if (args.selector) return page.locator(String(args.selector));
  throw new Error(t('Berikan "ref" (nomor dari browser_snapshot) atau "selector".'));
}

async function mustExist(loc, args) {
  if ((await loc.count()) === 0) {
    const which = args.ref !== undefined ? `ref ${args.ref}` : `"${args.selector}"`;
    throw new Error(t('Elemen {element} tidak ditemukan. Ambil browser_snapshot baru (nomor ref berubah setelah halaman berubah).', { element: which }));
  }
  return loc.first();
}

const refParams = {
  ref: { type: 'number', description: 'Element number from the latest browser_snapshot.' },
  selector: { type: 'string', description: 'Alternative: CSS selector or Playwright selector like "text=Login".' },
};

function normalizeUrl(u) {
  const url = String(u || '').trim();
  if (!url) throw new Error(t('Parameter "{name}" wajib diisi.', { name: 'url' }));
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return url;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?/i.test(url)) return 'http://' + url;
  return 'https://' + url;
}

const browserTools = [
  {
    name: 'browser_navigate',
    kind: 'browser-read',
    get label() {
      return t('Browser: buka');
    },
    description: 'Open a URL in the agent\'s browser window (Microsoft Edge by default). Returns the page text and numbered interactive elements.',
    parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    summarize: (a) => String(a.url || ''),
    async execute(args, ctx) {
      const page = await ctx.browser.page();
      const url = normalizeUrl(args.url);
      const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await settle(page);
      const status = res ? `${t('Status HTTP: {status}', { status: res.status() })}\n` : '';
      return { output: status + formatSnapshot(await snapshot(page)) + ctx.browser.takeDialogs() };
    },
  },
  {
    name: 'browser_snapshot',
    kind: 'browser-read',
    get label() {
      return t('Browser: baca halaman');
    },
    description: 'Read the current page: URL, visible text and numbered interactive elements. Call again after the page changes.',
    parameters: { type: 'object', properties: {} },
    summarize: () => '',
    async execute(_args, ctx) {
      const page = await ctx.browser.page();
      return { output: formatSnapshot(await snapshot(page)) + ctx.browser.takeDialogs() };
    },
  },
  {
    name: 'browser_click',
    kind: 'browser-act',
    get label() {
      return t('Browser: klik');
    },
    description: 'Click an element by its ref number from browser_snapshot (or a selector). Returns the updated element list.',
    parameters: {
      type: 'object',
      properties: { ...refParams, double: { type: 'boolean', description: 'Double-click.' }, button: { type: 'string', enum: ['left', 'right', 'middle'] } },
    },
    summarize: (a) => (a.ref !== undefined ? `ref ${a.ref}` : String(a.selector || '')),
    async execute(args, ctx) {
      const page = await ctx.browser.page();
      const el = await mustExist(locate(page, args), args);
      const popup = page.context().waitForEvent('page', { timeout: 1500 }).catch(() => null);
      await el.click({ timeout: 10000, button: args.button || 'left', clickCount: args.double ? 2 : 1 });
      const newPage = await popup;
      if (newPage) {
        ctx.browser.active = newPage;
        return { output: `${t('Diklik; tab baru terbuka.')}\n${await briefState(newPage, ctx.browser)}` };
      }
      return { output: `${t('Diklik.')}\n${await briefState(page, ctx.browser)}` };
    },
  },
  {
    name: 'browser_type',
    kind: 'browser-act',
    get label() {
      return t('Browser: ketik');
    },
    description: 'Type text into an input/textarea/contenteditable element (replaces its current value by default). Set submit=true to press Enter afterwards.',
    parameters: {
      type: 'object',
      properties: {
        ...refParams,
        text: { type: 'string' },
        submit: { type: 'boolean', description: 'Press Enter after typing.' },
        append: { type: 'boolean', description: 'Keep existing text and add to it.' },
      },
      required: ['text'],
    },
    summarize: (a) => `${a.ref !== undefined ? `ref ${a.ref}` : a.selector || ''}: "${String(a.text ?? '').slice(0, 60)}"`,
    async execute(args, ctx) {
      const page = await ctx.browser.page();
      const el = await mustExist(locate(page, args), args);
      const text = String(args.text ?? '');
      const editable = await el.evaluate((e) => e.isContentEditable).catch(() => false);
      if (args.append || editable) {
        await el.click({ timeout: 10000 });
        if (!args.append && editable) await page.keyboard.press('Control+A');
        await page.keyboard.type(text, { delay: 5 });
      } else {
        await el.fill(text, { timeout: 10000 });
      }
      if (args.submit) await el.press('Enter');
      return { output: `${args.submit ? t('Teks diketik lalu Enter.') : t('Teks diketik.')}\n${await briefState(page, ctx.browser)}` };
    },
  },
  {
    name: 'browser_select',
    kind: 'browser-act',
    get label() {
      return t('Browser: pilih opsi');
    },
    description: 'Choose an option in a <select> dropdown by its visible text or value.',
    parameters: { type: 'object', properties: { ...refParams, option: { type: 'string' } }, required: ['option'] },
    summarize: (a) => `ref ${a.ref ?? a.selector}: ${a.option}`,
    async execute(args, ctx) {
      const page = await ctx.browser.page();
      const el = await mustExist(locate(page, args), args);
      const opt = String(args.option);
      await el.selectOption({ label: opt }, { timeout: 5000 }).catch(() => el.selectOption(opt, { timeout: 5000 }));
      return { output: `${t('Opsi "{option}" dipilih.', { option: opt })}\n${await briefState(page, ctx.browser)}` };
    },
  },
  {
    name: 'browser_press_key',
    kind: 'browser-act',
    get label() {
      return t('Browser: tombol');
    },
    description: 'Press a keyboard key or shortcut in the page, e.g. "Enter", "Escape", "Tab", "ArrowDown", "Control+A".',
    parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
    summarize: (a) => String(a.key || ''),
    async execute(args, ctx) {
      const page = await ctx.browser.page();
      await page.keyboard.press(String(args.key));
      return { output: `${t('Tombol {key} ditekan.', { key: args.key })}\n${await briefState(page, ctx.browser)}` };
    },
  },
  {
    name: 'browser_scroll',
    kind: 'browser-read',
    get label() {
      return t('Browser: gulir');
    },
    description: 'Scroll the page up or down (amount in screens, default 1), or scroll an element into view with ref.',
    parameters: {
      type: 'object',
      properties: { direction: { type: 'string', enum: ['up', 'down'] }, amount: { type: 'number' }, ref: { type: 'number' } },
    },
    summarize: (a) => (a.ref !== undefined ? t('ke ref {ref}', { ref: a.ref }) : `${a.direction || 'down'} ${a.amount || 1}`),
    async execute(args, ctx) {
      const page = await ctx.browser.page();
      if (args.ref !== undefined) {
        const el = await mustExist(locate(page, { ref: args.ref }), args);
        await el.scrollIntoViewIfNeeded({ timeout: 5000 });
      } else {
        const sign = args.direction === 'up' ? -1 : 1;
        const screens = Math.min(Math.max(Number(args.amount) || 1, 0.25), 20);
        await page.evaluate((dy) => window.scrollBy(0, dy * window.innerHeight * 0.85), sign * screens);
      }
      await page.waitForTimeout(300);
      return { output: formatSnapshot(await snapshot(page, { maxText: 4000 })) };
    },
  },
  {
    name: 'browser_back',
    kind: 'browser-read',
    get label() {
      return t('Browser: kembali');
    },
    description: 'Go back to the previous page in the browser history.',
    parameters: { type: 'object', properties: {} },
    summarize: () => '',
    async execute(_args, ctx) {
      const page = await ctx.browser.page();
      await page.goBack({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => null);
      return { output: await briefState(page, ctx.browser) };
    },
  },
  {
    name: 'browser_screenshot',
    kind: 'browser-read',
    get label() {
      return t('Browser: screenshot');
    },
    description: 'Take a screenshot of the current page. The image is shown to the user, and to the model if it supports vision.',
    parameters: { type: 'object', properties: { full_page: { type: 'boolean' } } },
    summarize: (a) => (a.full_page ? t('satu halaman penuh') : ''),
    async execute(args, ctx) {
      const page = await ctx.browser.page();
      const buf = await page.screenshot({ type: 'jpeg', quality: 65, fullPage: !!args.full_page, timeout: 20000 });
      return {
        output:
          t('Screenshot {url} diambil.', { url: page.url() }) +
          (ctx.model?.vision ? '' : ` ${t('Model ini tidak mendukung gambar; gunakan browser_snapshot untuk membaca isi halaman.')}`),
        image: { base64: buf.toString('base64'), mime: 'image/jpeg' },
      };
    },
  },
  {
    name: 'browser_tabs',
    kind: 'browser-read',
    get label() {
      return t('Browser: tab');
    },
    description: 'Manage tabs: action "list", "new" (optionally with url), "switch" (index), "close" (index).',
    parameters: {
      type: 'object',
      properties: { action: { type: 'string', enum: ['list', 'new', 'switch', 'close'] }, index: { type: 'number' }, url: { type: 'string' } },
      required: ['action'],
    },
    summarize: (a) => `${a.action}${a.index !== undefined ? ' ' + a.index : ''}${a.url ? ' ' + a.url : ''}`,
    async execute(args, ctx) {
      const b = ctx.browser;
      await b.ensure();
      const pages = () => b.context.pages();
      if (args.action === 'new') {
        const p = await b.context.newPage();
        b.active = p;
        if (args.url) {
          await p.goto(normalizeUrl(args.url), { waitUntil: 'domcontentloaded', timeout: 45000 });
          await settle(p);
        }
      } else if (args.action === 'switch' || args.action === 'close') {
        const p = pages()[Number(args.index)];
        if (!p) throw new Error(t('Tab {index} tidak ada.', { index: args.index }));
        if (args.action === 'switch') {
          b.active = p;
          await p.bringToFront().catch(() => {});
        } else await p.close();
      }
      const list = await Promise.all(
        pages().map(async (p, i) => `${i}${p === b.active ? ` ${t('(aktif)')}` : ''}: ${await p.title().catch(() => '')} - ${p.url()}`),
      );
      return { output: `${t('Tab terbuka:')}\n${list.join('\n') || t('(tidak ada)')}` };
    },
  },
  {
    name: 'browser_evaluate',
    kind: 'browser-act',
    get label() {
      return t('Browser: jalankan JS');
    },
    description: 'Run JavaScript in the current page and return the result (JSON). Write a function body that uses "return".',
    parameters: { type: 'object', properties: { script: { type: 'string' } }, required: ['script'] },
    summarize: (a) => String(a.script || '').slice(0, 80),
    async execute(args, ctx) {
      const page = await ctx.browser.page();
      const result = await page.evaluate(`(async () => { ${String(args.script)} })()`);
      let text;
      try {
        text = JSON.stringify(result, null, 2);
      } catch {
        text = String(result);
      }
      return { output: truncateEnd(text === undefined ? 'undefined' : text, 20000) };
    },
  },
  {
    name: 'browser_close',
    kind: 'browser-read',
    get label() {
      return t('Browser: tutup');
    },
    description: 'Close the agent\'s browser window.',
    parameters: { type: 'object', properties: {} },
    summarize: () => '',
    async execute(_args, ctx) {
      await ctx.browser.close();
      return { output: t('Browser ditutup.') };
    },
  },
];

module.exports = { BrowserManager, browserTools, htmlSnapshotForTest: pageSnapshotScript };
