/* Venice Agent – window UI. Talks to the main process only through window.api (preload). */
(function () {
  'use strict';

  const api = window.api;
  const I = window.Icons;
  const MD = window.Markdown;
  const t = window.I18n.t;
  const esc = MD.escape;
  const $ = (sel, root = document) => root.querySelector(sel);

  const els = {
    sessionList: $('#session-list'),
    messages: $('#messages'),
    input: $('#input'),
    sendBtn: $('#send-btn'),
    attachBtn: $('#attach-btn'),
    attachInput: $('#attach-input'),
    attachments: $('#attachments'),
    dropHint: $('#drop-hint'),
    modelBtn: $('#model-btn'),
    modeNote: $('#mode-note'),
    usage: $('#usage'),
    title: $('#session-title'),
    workdirChip: $('#workdir-chip'),
    permMode: $('#perm-mode'),
    banner: $('#banner'),
    popover: $('#model-popover'),
    modelSearch: $('#model-search'),
    modelList: $('#model-list'),
    modelRefresh: $('#model-refresh'),
    modelManual: $('#model-manual'),
    modelManualBtn: $('#model-manual-btn'),
    modal: $('#settings-modal'),
    toast: $('#toast'),
    balance: $('#balance'),
    balanceAmount: $('#balance-amount'),
    balanceDetail: $('#balance-detail'),
    balanceRefresh: $('#balance-refresh'),
    app: $('#app'),
    filesTitle: $('#files-title'),
    filesBody: $('#files-body'),
    mention: $('#mention'),
    updatePill: $('#update-pill'),
    updateModal: $('#update-modal'),
    updateBody: $('#update-body'),
    updateGo: $('#update-go'),
  };

  const TOPUP_URL = 'https://venice.ai/settings/api';

  const modeHelp = (mode) =>
    ({
      manual: t('Manual: setiap perintah, edit file, dan aksi browser menunggu izin Anda.'),
      auto: t('Auto: aksi dijalankan otomatis; hanya aksi berbahaya (hapus data, edit di luar folder) yang ditanya.'),
      bypass: t('Bypass Permission: semua aksi langsung diizinkan tanpa bertanya.'),
    })[mode];
  const normMode = (m) => (m === 'auto' || m === 'bypass' || m === 'manual' ? m : m === 'auto-all' ? 'auto' : 'manual');

  const examples = () => [
    t('Jelaskan isi folder ini dan apa fungsinya'),
    t('Buat halaman web portofolio sederhana, lalu buka di browser untuk dicek'),
    t('Cari error di proyek ini lalu perbaiki'),
    t('Buka situs berita dan ringkas 5 berita utama hari ini'),
  ];

  /** Untitled sessions are stored as 'Sesi baru': show that in the current language. */
  const displayTitle = (title) => (!title || title === 'Sesi baru' || title === 'New session' ? t('Sesi baru') : title);

  /** Text written by the agent core in an earlier session: translate it if it is a known string. */
  const tx = (s) => (s ? t(String(s)) : '');

  /** Static text in index.html: text nodes, a few attributes and [data-i18n-html] blocks. */
  function translateDom(root = document.body) {
    document.documentElement.lang = window.I18n.getLang();
    if (window.I18n.getLang() === 'id') return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const n of nodes) {
      const raw = n.nodeValue;
      const key = raw.trim();
      if (!key || n.parentElement.closest('[data-i18n-html], script, style')) continue;
      const out = t(key);
      if (out !== key) n.nodeValue = raw.replace(key, out);
    }
    root.querySelectorAll('[placeholder], [title], [aria-label]').forEach((el) => {
      for (const a of ['placeholder', 'title', 'aria-label']) {
        const v = el.getAttribute(a);
        if (v && t(v) !== v) el.setAttribute(a, t(v));
      }
    });
    root.querySelectorAll('[data-i18n-html]').forEach((el) => {
      const key = el.innerHTML.trim();
      if (t(key) !== key) el.innerHTML = t(key);
    });
  }

  const state = {
    settings: {},
    sessions: [],
    current: null,
    models: [],
    modelsError: '',
    modelsLoading: false,
    draftWorkdir: '',
    running: new Set(),
    modelKb: -1,
    balance: null,
    balanceLoading: false,
    update: null,
  };

  const itemNodes = new Map();
  const dirty = new Set();
  const openTools = new Set();
  const closedTools = new Set();
  let rafId = 0;
  let stickBottom = true;

  /* ---------------- helpers ---------------- */

  function fillIcons(root = document) {
    root.querySelectorAll('[data-icon]').forEach((el) => {
      if (el.dataset.filled) return;
      el.innerHTML = I[el.dataset.icon] || '';
      el.dataset.filled = '1';
      el.style.display = 'inline-flex';
    });
  }

  let toastTimer = 0;
  function toast(text, isError = false) {
    els.toast.textContent = text;
    els.toast.classList.toggle('error', isError);
    els.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.remove('show'), isError ? 5000 : 2600);
  }

  function basename(p) {
    if (!p) return '';
    const parts = String(p).split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] || p;
  }

  function timeAgo(ts) {
    if (!ts) return '';
    const s = Math.floor((Date.now() - ts) / 1000);
    if (s < 60) return t('baru saja');
    if (s < 3600) return t('{n} mnt lalu', { n: Math.floor(s / 60) });
    if (s < 86400) return t('{n} jam lalu', { n: Math.floor(s / 3600) });
    if (s < 172800) return t('kemarin');
    if (s < 604800) return t('{n} hari lalu', { n: Math.floor(s / 86400) });
    return new Date(ts).toLocaleDateString(window.I18n.locale(), { day: 'numeric', month: 'short' });
  }

  function fmtK(n) {
    if (!n) return '0';
    return n >= 1000 ? `${(n / 1000).toFixed(n >= 100000 ? 0 : 1)}K` : String(n);
  }

  function oneLine(s) {
    return String(s || '').replace(/\s+/g, ' ').trim();
  }

  function tail(s, max) {
    s = String(s || '');
    return s.length > max ? `…${s.slice(s.length - max)}` : s;
  }

  function findModel(id) {
    return state.models.find((m) => m.id === id) || null;
  }

  function currentModelId() {
    return (state.current && state.current.model) || state.settings.defaultModel || '';
  }

  function isRunning() {
    return !!(state.current && state.running.has(state.current.id));
  }

  /* ---------------- events from the agent ---------------- */

  api.onEvent((ev) => {
    if (ev.type === 'balance') {
      state.balance = ev.balance;
      renderBalance();
      return;
    }
    if (ev.type === 'update') {
      state.update = ev.update;
      renderUpdate();
      return;
    }
    if (ev.type === 'run-state') {
      if (ev.running) state.running.add(ev.sessionId);
      else state.running.delete(ev.sessionId);
      updateComposer();
      renderSessionList();
      if (!ev.running) {
        refreshSessions();
        refreshFilesSoon();
        renderUpdate();
      }
      return;
    }
    if (ev.type === 'session-meta') {
      const s = state.sessions.find((x) => x.id === ev.sessionId);
      if (s) s.title = ev.title;
      if (state.current && state.current.id === ev.sessionId) state.current.title = ev.title;
      renderSessionList();
      renderTopbar();
      return;
    }
    const cur = state.current;
    if (!cur || cur.id !== ev.sessionId) return;
    const find = (id) => cur.items.find((i) => i.id === id);
    switch (ev.type) {
      case 'item':
        cur.items.push(ev.item);
        appendItem(ev.item);
        break;
      case 'item-update': {
        const it = find(ev.id);
        if (it) {
          Object.assign(it, ev.changes);
          if (ev.changes.status && ev.changes.status !== 'running') it.live = '';
          if (ev.changes.status === 'done' && /^(write_file|edit_file|run_command)$/.test(it.name)) refreshFilesSoon();
          markDirty(it.id);
        }
        break;
      }
      case 'item-delta': {
        const it = find(ev.id);
        if (it) {
          it[ev.field] = (it[ev.field] || '') + ev.text;
          if (ev.field === 'live' && it.live.length > 40000) it.live = it.live.slice(-30000);
          markDirty(it.id);
        }
        break;
      }
      case 'item-remove': {
        cur.items = cur.items.filter((i) => i.id !== ev.id);
        const node = itemNodes.get(ev.id);
        if (node) node.remove();
        itemNodes.delete(ev.id);
        break;
      }
      case 'usage':
        cur.usage = ev.usage;
        renderUsage();
        break;
      default:
        break;
    }
  });

  /* ---------------- message rendering ---------------- */

  function markDirty(id) {
    dirty.add(id);
    if (!rafId) rafId = requestAnimationFrame(flushDirty);
  }

  function flushDirty() {
    rafId = 0;
    const cur = state.current;
    if (!cur) return;
    for (const id of dirty) {
      const it = cur.items.find((i) => i.id === id);
      const node = itemNodes.get(id);
      if (it && node) renderItem(it, node);
    }
    dirty.clear();
    scrollIfStuck();
  }

  function scrollIfStuck() {
    if (stickBottom) els.messages.scrollTop = els.messages.scrollHeight;
  }

  els.messages.addEventListener('scroll', () => {
    const m = els.messages;
    stickBottom = m.scrollHeight - m.scrollTop - m.clientHeight < 90;
  });

  function splitAssistant(text, reasoningField) {
    let reasoning = reasoningField || '';
    let body = String(text || '');
    const fake = body.search(/<tool_result\b/i);
    if (fake >= 0) body = body.slice(0, fake);
    body = body.replace(/<tool_call>[\s\S]*?(<\/tool_call>|$)/gi, '');
    body = body.replace(/<think>([\s\S]*?)(<\/think>|$)/gi, (_m, r) => {
      reasoning += (reasoning ? '\n' : '') + r;
      return '';
    });
    const close = body.toLowerCase().indexOf('</think>');
    if (close >= 0) {
      reasoning += body.slice(0, close);
      body = body.slice(close + 8);
    }
    return { reasoning: reasoning.trim(), answer: body.trim() };
  }

  function toolIcon(name) {
    if (name === 'run_command') return I.terminal;
    if (name === 'background_process') return I.layers;
    if (name === 'read_file') return I.file;
    if (name === 'write_file' || name === 'edit_file') return I.edit;
    if (name === 'list_files') return I.folder;
    if (name === 'search_files') return I.search;
    if (name === 'web_fetch') return I.globe;
    if (String(name).startsWith('browser_')) return I.browser;
    if (name === 'ask_user') return I.help;
    return I.chip;
  }

  function statusHtml(status, it) {
    switch (status) {
      case 'running':
        return '<span class="tool-status"><span class="spinner"></span>' + t('berjalan') + '</span>';
      case 'waiting':
        if (it && it.question) return `<span class="tool-status waiting">${I.help}${t('menunggu jawaban')}</span>`;
        return `<span class="tool-status waiting">${I.shield}${t('menunggu izin')}</span>`;
      case 'done':
        return `<span class="tool-status done">${I.check}</span>`;
      case 'error':
        return `<span class="tool-status error">${I.x}${t('gagal')}</span>`;
      case 'denied':
        return `<span class="tool-status denied">${I.ban}${t('ditolak')}</span>`;
      case 'cancelled':
        return `<span class="tool-status">${t('dibatalkan')}</span>`;
      default:
        return '';
    }
  }

  function diffHtml(removed, added, path, line) {
    const del = String(removed ?? '').split(/\r?\n/).map((l) => `<div class="del">- ${esc(l)}</div>`).join('');
    const add = String(added ?? '').split(/\r?\n/).map((l) => `<div class="add">+ ${esc(l)}</div>`).join('');
    const head = path ? `<div class="lbl">${esc(path)}${line ? ` · ${t('baris {n}', { n: line })}` : ''}</div>` : '';
    return `${head}<div class="diff">${del}${add}</div>`;
  }

  function isToolOpen(it) {
    if (openTools.has(it.id)) return true;
    if (closedTools.has(it.id)) return false;
    return it.status === 'running' && !!it.live;
  }

  function toolBody(it) {
    let h = '';
    const args = it.args && typeof it.args === 'object' ? it.args : null;
    const bigArgTools = ['write_file', 'edit_file', 'ask_user'];
    if (!args && it.args) h += `<div class="lbl">${t('Argumen (mentah)')}</div><pre>${esc(String(it.args))}</pre>`;
    else if (args && Object.keys(args).length > 1 && !bigArgTools.includes(it.name)) {
      h += `<div class="lbl">${t('Argumen')}</div><pre>${esc(JSON.stringify(args, null, 2))}</pre>`;
    } else if (args && it.name === 'browser_evaluate') {
      h += `<pre>${esc(args.script || '')}</pre>`;
    }
    const d = it.display;
    if (d && d.kind === 'answer') {
      return `<div class="lbl">${t('Pertanyaan')}</div><div class="ask-done-q">${esc(d.question)}</div>` +
        `<div class="lbl">${t('Jawaban Anda')}</div><div class="ask-done-a">${d.skipped ? `<span class="muted">${t('(dilewati)')}</span>` : esc(d.answer)}</div>`;
    }
    if (d && d.kind === 'diff') h += diffHtml(d.removed, d.added, d.path, d.line);
    if (d && d.kind === 'write') {
      h += `<div class="lbl">${esc(d.path)} · ${t('{n} baris', { n: d.lines })} ${d.existed ? t('(ditimpa)') : t('(baru)')}</div><pre>${esc(d.preview)}${d.lines > 60 ? '\n…' : ''}</pre>`;
    }
    if (it.image) h += `<img class="tool-img" src="${it.image}" alt="Screenshot">`;
    if (it.imageDropped) h += `<div class="muted tiny">${t('(screenshot lama tidak disimpan)')}</div>`;
    const out = it.status === 'running' ? it.live || '' : it.output || '';
    if (out && !(d && it.status === 'done')) h += `<pre>${esc(tail(out, 20000))}</pre>`;
    else if (out && d) h += `<div class="muted tiny">${esc(oneLine(out))}</div>`;
    else if (it.status === 'running') h += `<div class="muted tiny">${t('Menunggu output…')}</div>`;
    return h || `<div class="muted tiny">${t('Tidak ada output.')}</div>`;
  }

  function permHtml(it) {
    const p = it.permission;
    const a = it.args && typeof it.args === 'object' ? it.args : {};
    let preview;
    if (it.name === 'run_command') {
      preview = `<pre>${esc(a.command || '')}</pre>`;
      if (a.cwd) preview += `<div class="muted tiny">${t('Folder: {path}', { path: esc(a.cwd) })}</div>`;
      if (a.background) preview += `<div class="muted tiny">${t('Akan berjalan di latar belakang.')}</div>`;
    } else if (it.name === 'edit_file') {
      preview = diffHtml(a.old_string, a.new_string, a.path);
    } else if (it.name === 'write_file') {
      const lines = String(a.content || '').split(/\r?\n/);
      preview = `<div class="lbl">${esc(a.path || '')} · ${t('{n} baris', { n: lines.length })}</div><pre>${esc(lines.slice(0, 40).join('\n'))}${lines.length > 40 ? '\n…' : ''}</pre>`;
    } else if (it.name === 'browser_type') {
      preview = `<div class="lbl">${t('Teks yang akan diketik')}${a.submit ? t(' (lalu Enter)') : ''}</div><pre>${esc(String(a.text ?? ''))}</pre>`;
    } else if (it.name === 'browser_evaluate') {
      preview = `<pre>${esc(a.script || '')}</pre>`;
    } else {
      preview = `<pre>${esc(JSON.stringify(a, null, 2))}</pre>`;
    }
    return `<div class="perm" data-req="${esc(p.requestId)}">
      <div class="perm-reason">${p.danger ? I.alert : I.shield}<span>${esc(p.reason ? tx(p.reason) : t('Izinkan aksi ini?'))}</span></div>
      ${preview}
      <div class="perm-actions">
        <button class="btn small ${p.danger ? 'danger' : 'primary'}" type="button" data-act="allow">${t('Izinkan')}</button>
        ${p.canAlways ? `<button class="btn small" type="button" data-act="always">${esc(tx(p.alwaysLabel))}</button>` : ''}
        <button class="btn small ghost" type="button" data-act="deny">${t('Tolak')}</button>
        <input type="text" class="perm-note" placeholder="${t('Catatan untuk agen jika ditolak (opsional)')}">
      </div>
    </div>`;
  }

  function questionHtml(it) {
    const q = it.question;
    const opts = Array.isArray(q.options) ? q.options : [];
    let choices = '';
    if (opts.length && q.multiple) {
      choices = `<div class="ask-opts multi">${opts.map((o) => `<label class="ask-check"><input type="checkbox" value="${esc(o)}"><span>${esc(o)}</span></label>`).join('')}</div>`;
    } else if (opts.length) {
      choices = `<div class="ask-opts">${opts.map((o, i) => `<button class="ask-opt" type="button" data-act="answer-opt" data-value="${esc(o)}"><span class="ask-num">${i + 1}</span>${esc(o)}</button>`).join('')}</div>`;
    }
    return `<div class="ask" data-req="${esc(q.requestId)}">
      <div class="ask-q">${I.help}<span>${esc(q.question)}</span></div>
      ${choices}
      <div class="ask-actions">
        <input type="text" class="ask-text" placeholder="${opts.length ? t('Atau tulis jawaban sendiri…') : t('Tulis jawaban Anda…')}">
        <button class="btn small primary" type="button" data-act="answer-send">${t('Kirim')}</button>
        <button class="btn small ghost" type="button" data-act="answer-skip">${t('Lewati')}</button>
      </div>
      <div class="muted tiny">${t('Pertanyaan selalu menunggu jawaban Anda, apa pun mode izinnya.')}</div>
    </div>`;
  }

  function renderItem(it, node) {
    if (it.type === 'user') {
      node.className = 'msg user';
      node.innerHTML = `${userAttachmentsHtml(it.attachments)}${it.text ? `<div class="bubble">${esc(it.text)}</div>` : ''}`;
    } else if (it.type === 'assistant') {
      node.className = 'msg assistant';
      const { reasoning, answer } = splitAssistant(it.content, it.reasoning);
      if (!reasoning && !answer && !it.streaming) {
        node.hidden = true;
        node.innerHTML = '';
        return;
      }
      node.hidden = false;
      const wasOpen = !!(node.querySelector('details.thinking') || {}).open;
      let html = '';
      if (reasoning) {
        const label = it.streaming && !answer ? t('Sedang berpikir…') : t('Proses berpikir');
        html += `<details class="thinking"${wasOpen ? ' open' : ''}><summary>${I.chevronRight}<span>${label}</span></summary><div class="th-body">${esc(reasoning)}</div></details>`;
      }
      if (answer) html += `<div class="md">${MD.render(answer)}</div>`;
      else if (it.streaming && !reasoning) html += '<div class="typing"><i></i><i></i><i></i></div>';
      node.innerHTML = html;
    } else if (it.type === 'tool') {
      const open = isToolOpen(it);
      const danger = !!(it.permission && it.permission.danger);
      node.className = `tool ${it.status || ''}${open ? ' open' : ''}${danger ? ' danger' : ''}`;
      let html =
        `<button class="tool-head" type="button" data-act="toggle"><span class="tool-chev">${I.chevronRight}</span>` +
        `<span class="tool-icon">${toolIcon(it.name)}</span><span class="tool-label">${esc(tx(it.label) || it.name)}</span>` +
        `<span class="tool-summary">${esc(oneLine(toolSummary(it)))}</span>${statusHtml(it.status, it)}</button>`;
      if (open) html += `<div class="tool-body">${toolBody(it)}</div>`;
      if (it.status === 'waiting' && it.permission) html += permHtml(it);
      if (it.status === 'waiting' && it.question) html += questionHtml(it);
      // Keep what the user already typed or ticked when the card is redrawn.
      const keep = {
        note: (node.querySelector('.perm-note') || {}).value || '',
        text: (node.querySelector('.ask-text') || {}).value || '',
        checked: [...node.querySelectorAll('.ask-check input:checked')].map((c) => c.value),
      };
      node.innerHTML = html;
      if (keep.note && node.querySelector('.perm-note')) node.querySelector('.perm-note').value = keep.note;
      if (keep.text && node.querySelector('.ask-text')) node.querySelector('.ask-text').value = keep.text;
      node.querySelectorAll('.ask-check input').forEach((c) => (c.checked = keep.checked.includes(c.value)));
    } else if (it.type === 'notice') {
      node.className = `notice ${it.level || 'info'}`;
      const icon = it.level === 'error' || it.level === 'warn' ? I.alert : I.info;
      node.innerHTML = `${icon}<div>${esc(tx(it.text))}</div>`;
    }
  }

  function innerContainer() {
    let inner = $('.msgs-inner', els.messages);
    if (!inner) {
      els.messages.innerHTML = '<div class="msgs-inner"></div>';
      inner = $('.msgs-inner', els.messages);
    }
    return inner;
  }

  function appendItem(it) {
    const inner = innerContainer();
    const empty = $('.session-empty', inner);
    if (empty) empty.remove();
    const node = document.createElement('div');
    node.dataset.id = it.id;
    itemNodes.set(it.id, node);
    renderItem(it, node);
    inner.appendChild(node);
    if (it.type === 'user') stickBottom = true;
    scrollIfStuck();
  }

  function renderMessages() {
    itemNodes.clear();
    dirty.clear();
    const cur = state.current;
    if (!cur) {
      els.messages.innerHTML = renderWelcome();
      return;
    }
    els.messages.innerHTML = '<div class="msgs-inner"></div>';
    const inner = innerContainer();
    if (!cur.items.length) {
      inner.innerHTML = `<div class="session-empty">${t('Sesi di <b>{name}</b>. Ketik permintaan Anda di bawah.', { name: esc(basename(cur.workdir)) })}</div>`;
    }
    for (const it of cur.items) {
      const node = document.createElement('div');
      node.dataset.id = it.id;
      itemNodes.set(it.id, node);
      renderItem(it, node);
      inner.appendChild(node);
    }
    stickBottom = true;
    requestAnimationFrame(scrollIfStuck);
  }

  function renderWelcome() {
    const draft = state.draftWorkdir;
    const recents = projectGroups().filter((g) => !samePath(g.path, draft)).slice(0, 5).map((g) => g.path);
    return `<div class="welcome">
      <div class="welcome-logo">${I.logo}</div>
      <h1>${t('Apa yang ingin dikerjakan?')}</h1>
      <p>${t('Pilih folder proyek, lalu agen bekerja langsung di situ: membaca, membuat, dan mengedit file tanpa perlu diunggah. Ketik @ untuk menyebut sebuah file. Mode izin di kanan atas (Manual, Auto, Bypass) menentukan kapan agen meminta izin Anda.')}</p>
      <div class="folder-pick">${I.folder}<span class="fp-path">${esc(draft || t('Belum ada folder proyek'))}</span>
        <button class="btn small" type="button" data-act="pick-folder">${draft ? t('Ganti…') : t('Pilih folder…')}</button></div>
      ${recents.length ? `<div class="recent">${recents.map((p) => `<button class="chip" type="button" data-act="recent" data-path="${esc(p)}" title="${esc(p)}">${I.folder}<span class="p">${esc(p)}</span></button>`).join('')}</div>` : '<div class="recent"></div>'}
      <div class="examples">${examples().map((ex) => `<button class="example" type="button" data-act="example" data-text="${esc(ex)}">${esc(ex)}</button>`).join('')}</div>
    </div>`;
  }

  els.messages.addEventListener('click', (e) => {
    const link = e.target.closest('a[href]');
    if (link) {
      e.preventDefault();
      api.openExternal(link.getAttribute('href'));
      return;
    }
    const copy = e.target.closest('.copy-btn');
    if (copy) {
      const code = copy.closest('.code-block').querySelector('code').textContent;
      navigator.clipboard.writeText(code).then(() => {
        copy.textContent = t('Tersalin');
        setTimeout(() => (copy.textContent = t('Salin')), 1200);
      });
      return;
    }
    const att = e.target.closest('.att-open');
    if (att) {
      if (att.dataset.path) api.openPath(att.dataset.path);
      return;
    }
    const img = e.target.closest('.tool-img');
    if (img) {
      img.classList.toggle('big');
      return;
    }
    const actEl = e.target.closest('[data-act]');
    if (!actEl) return;
    const act = actEl.dataset.act;
    if (act === 'toggle') {
      const id = actEl.closest('.tool').dataset.id;
      const it = state.current && state.current.items.find((i) => i.id === id);
      if (!it) return;
      if (isToolOpen(it)) {
        openTools.delete(id);
        closedTools.add(id);
      } else {
        closedTools.delete(id);
        openTools.add(id);
      }
      renderItem(it, itemNodes.get(id));
    } else if (act === 'allow' || act === 'always' || act === 'deny') {
      answerPermission(actEl.closest('.perm'), act);
    } else if (act === 'answer-opt') {
      answerQuestion(actEl.closest('.ask'), actEl.dataset.value);
    } else if (act === 'answer-send') {
      const box = actEl.closest('.ask');
      const picked = [...box.querySelectorAll('.ask-check input:checked')].map((c) => c.value);
      const own = ($('.ask-text', box) || {}).value || '';
      const answer = [...picked, own.trim()].filter(Boolean).join(', ');
      if (!answer) {
        toast(picked.length || !box.querySelector('.ask-opts') ? t('Tulis jawaban dulu, atau tekan Lewati.') : t('Pilih salah satu opsi atau tulis jawaban sendiri.'));
        return;
      }
      answerQuestion(box, answer);
    } else if (act === 'answer-skip') {
      answerQuestion(actEl.closest('.ask'), '');
    } else if (act === 'pick-folder') {
      pickDraftFolder();
    } else if (act === 'recent') {
      switchProject(actEl.dataset.path);
    } else if (act === 'example') {
      els.input.value = actEl.dataset.text;
      autosize();
      els.input.focus();
    } else if (act === 'open-settings') {
      openSettings();
    }
  });

  els.messages.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.classList.contains('perm-note')) {
      e.preventDefault();
      answerPermission(e.target.closest('.perm'), 'deny');
    }
    if (e.key === 'Enter' && e.target.classList.contains('ask-text')) {
      e.preventDefault();
      const send = e.target.closest('.ask').querySelector('[data-act="answer-send"]');
      if (send) send.click();
    }
  });

  function answerQuestion(box, answer) {
    if (!box) return;
    box.querySelectorAll('button, input').forEach((b) => (b.disabled = true));
    api.answerQuestion(box.dataset.req, answer).then((ok) => {
      if (!ok) toast(t('Pertanyaan ini sudah tidak berlaku.'), true);
    });
  }

  function toolSummary(it) {
    const d = it.display;
    if (d && d.kind === 'answer') return `${d.question} → ${d.skipped ? t('(dilewati)') : d.answer}`;
    return tx(it.summary);
  }

  function answerPermission(permEl, decision) {
    if (!permEl) return;
    const note = ($('.perm-note', permEl) || {}).value || '';
    permEl.querySelectorAll('button, input').forEach((b) => (b.disabled = true));
    api.respondPermission(permEl.dataset.req, decision, note).then((ok) => {
      if (!ok) toast(t('Permintaan izin ini sudah tidak berlaku.'), true);
    });
  }

  /* ---------------- sidebar ---------------- */

  const pathKey = (p) => String(p || '').replace(/[\\/]+$/, '').toLowerCase();
  const samePath = (a, b) => pathKey(a) === pathKey(b);
  const currentWorkdir = () => (state.current ? state.current.workdir : state.draftWorkdir) || '';
  const GROUP_LIMIT = 8;
  const fullGroups = new Set(); // projects whose whole session list is shown

  /** Opened folders plus the folders of all sessions, most recently used first. */
  function projectGroups() {
    const map = new Map();
    const group = (p, at) => {
      const key = pathKey(p);
      if (!key) return null;
      if (!map.has(key)) map.set(key, { key, path: p, at: 0, sessions: [] });
      const g = map.get(key);
      g.at = Math.max(g.at, at || 0);
      return g;
    };
    for (const p of state.settings.projects || []) group(p.path, p.at);
    for (const s of state.sessions) {
      const g = group(s.workdir, s.updatedAt);
      if (g) g.sessions.push(s);
    }
    return [...map.values()].sort((a, b) => b.at - a.at);
  }

  function sessionRow(s, cur) {
    const running = state.running.has(s.id);
    return `<div class="s-item${s.id === cur ? ' active' : ''}" data-id="${esc(s.id)}" role="button" tabindex="0">
          <div class="s-title">${running ? '<span class="s-dot"></span>' : ''}<span class="t">${esc(displayTitle(s.title))}</span></div>
          <div class="s-sub">${timeAgo(s.updatedAt)}</div>
          <div class="s-actions"><button type="button" data-sact="rename" title="${t('Ganti nama')}">${I.pencil}</button><button type="button" data-sact="delete" title="${t('Hapus sesi')}">${I.trash}</button></div>
        </div>`;
  }

  function renderSessionList() {
    const cur = state.current ? state.current.id : null;
    const groups = projectGroups();
    if (!groups.length) {
      els.sessionList.innerHTML = `<div class="side-empty">${t('Belum ada proyek. Buka sebuah folder, lalu kirim permintaan pertama Anda.')}</div>`;
      return;
    }
    const collapsed = new Set(state.settings.collapsedProjects || []);
    const here = pathKey(currentWorkdir());
    els.sessionList.innerHTML = groups
      .map((g) => {
        const open = !collapsed.has(g.key);
        const all = fullGroups.has(g.key) || g.sessions.length <= GROUP_LIMIT + 1 || g.sessions.findIndex((s) => s.id === cur) >= GROUP_LIMIT;
        const shown = all ? g.sessions : g.sessions.slice(0, GROUP_LIMIT);
        let body = '';
        if (open) {
          body = shown.map((s) => sessionRow(s, cur)).join('') || `<div class="p-none">${t('Belum ada sesi')}</div>`;
          if (!all) body += `<button class="p-more" type="button" data-pact="all">${t('Tampilkan semua ({n})', { n: g.sessions.length })}</button>`;
        }
        return `<div class="p-group${open ? ' open' : ''}" data-path="${esc(g.path)}" data-key="${esc(g.key)}">
          <div class="p-head${g.key === here ? ' current' : ''}">
            <button class="p-chev" type="button" data-pact="toggle" title="${open ? t('Ciutkan') : t('Bentangkan')}">${I.chevronRight}</button>
            <button class="p-name" type="button" data-pact="open" title="${esc(g.path)}"><span class="p-ic">${I.folder}</span><span>${esc(basename(g.path))}</span></button>
            ${g.sessions.length ? '' : `<button class="p-act" type="button" data-pact="remove" title="${t('Hapus dari daftar (file tidak dihapus)')}">${I.x}</button>`}
            <button class="p-act" type="button" data-pact="new" title="${t('Sesi baru di proyek ini')}">${I.plus}</button>
          </div>${body}</div>`;
      })
      .join('');
  }

  async function projectAction(act, el) {
    const { path, key } = el.closest('.p-group').dataset;
    if (act === 'toggle') {
      const set = new Set(state.settings.collapsedProjects || []);
      if (!set.delete(key)) set.add(key);
      state.settings.collapsedProjects = [...set];
      renderSessionList();
      api.setSettings({ collapsedProjects: [...set] });
    } else if (act === 'all') {
      fullGroups.add(key);
      renderSessionList();
    } else if (act === 'remove') {
      state.settings = await api.removeProject(path);
      if (!state.current && samePath(state.draftWorkdir, path)) state.draftWorkdir = '';
      renderAll();
    } else {
      switchProject(path);
    }
  }

  /** Starts a new session in a project folder. */
  async function switchProject(path) {
    const r = await api.openProject(path);
    if (!r.ok) {
      toast(r.error, true);
      return;
    }
    state.settings = r.settings;
    const key = pathKey(path);
    if ((state.settings.collapsedProjects || []).includes(key)) {
      state.settings.collapsedProjects = state.settings.collapsedProjects.filter((k) => k !== key);
      api.setSettings({ collapsedProjects: state.settings.collapsedProjects });
    }
    newSession(path);
  }

  els.sessionList.addEventListener('click', async (e) => {
    const pact = e.target.closest('[data-pact]');
    if (pact) {
      projectAction(pact.dataset.pact, pact);
      return;
    }
    const row = e.target.closest('.s-item');
    if (!row) return;
    const id = row.dataset.id;
    const sact = e.target.closest('[data-sact]');
    if (sact && sact.dataset.sact === 'delete') {
      const s = state.sessions.find((x) => x.id === id);
      if (!window.confirm(`${t('Hapus sesi "{title}"?', { title: s ? displayTitle(s.title) : '' })}\n${t('Riwayatnya tidak bisa dikembalikan.')}`)) return;
      await api.deleteSession(id);
      if (state.current && state.current.id === id) newSession();
      await refreshSessions();
      return;
    }
    if (sact && sact.dataset.sact === 'rename') {
      startRename(row, id);
      return;
    }
    if (e.target.closest('.s-rename')) return;
    openSession(id);
  });

  els.sessionList.addEventListener('keydown', (e) => {
    const row = e.target.closest('.s-item');
    if (row && e.key === 'Enter' && !e.target.closest('.s-rename')) openSession(row.dataset.id);
  });

  function startRename(row, id) {
    const s = state.sessions.find((x) => x.id === id);
    const titleEl = $('.s-title', row);
    titleEl.innerHTML = `<input class="s-rename" value="${esc(s ? s.title : '')}">`;
    const input = $('input', titleEl);
    input.focus();
    input.select();
    let done = false;
    const finish = async (save) => {
      if (done) return;
      done = true;
      const title = input.value.trim();
      if (save && title) {
        await api.updateSession(id, { title });
        if (s) s.title = title;
        if (state.current && state.current.id === id) state.current.title = title;
        renderTopbar();
      }
      renderSessionList();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') finish(true);
      if (e.key === 'Escape') finish(false);
    });
    input.addEventListener('blur', () => finish(true));
  }

  async function refreshSessions() {
    state.sessions = await api.listSessions();
    for (const s of state.sessions) if (s.running) state.running.add(s.id);
    renderSessionList();
  }

  /* ---------------- top bar ---------------- */

  function renderTopbar() {
    const cur = state.current;
    els.title.textContent = cur ? displayTitle(cur.title) : t('Sesi baru');
    const wd = cur ? cur.workdir : state.draftWorkdir;
    els.workdirChip.innerHTML = `${I.folder}<span class="p">${esc(wd ? basename(wd) : t('Buka folder proyek'))}</span>`;
    els.workdirChip.title = cur ? `${wd}\n${t('Buka folder di File Explorer')}` : `${wd ? `${wd}\n` : ''}${t('Klik untuk memilih folder proyek lain')}`;
    const mode = normMode((cur && cur.permissionMode) || state.settings.permissionMode);
    els.permMode.value = mode;
    els.permMode.classList.toggle('auto', mode === 'auto');
    els.permMode.classList.toggle('bypass', mode === 'bypass');
    els.permMode.title = modeHelp(mode);
  }

  els.workdirChip.addEventListener('click', () => {
    if (state.current) api.openPath(state.current.workdir);
    else pickDraftFolder();
  });

  els.title.addEventListener('dblclick', () => {
    if (!state.current) return;
    const row = els.sessionList.querySelector(`.s-item[data-id="${state.current.id}"]`);
    if (row) startRename(row, state.current.id);
  });

  els.permMode.addEventListener('change', async () => {
    const mode = els.permMode.value;
    if (
      mode === 'bypass' &&
      !window.confirm(
        [
          t('Bypass Permission membuat agen menjalankan SEMUA aksi tanpa bertanya, termasuk menghapus file dan perintah berbahaya lainnya.'),
          t('Pertanyaan pilihan dari agen tetap harus Anda jawab sendiri.'),
          t('Lanjutkan?'),
        ].join('\n\n'),
      )
    ) {
      renderTopbar();
      return;
    }
    if (state.current) {
      const s = await api.updateSession(state.current.id, { permissionMode: mode });
      if (s) state.current.permissionMode = s.permissionMode;
    } else {
      state.settings = await api.setSettings({ permissionMode: mode });
    }
    renderTopbar();
    toast(modeHelp(mode));
  });

  /* ---------------- composer ---------------- */

  function autosize() {
    els.input.style.height = 'auto';
    els.input.style.height = `${Math.min(els.input.scrollHeight, window.innerHeight * 0.4)}px`;
  }

  function updateComposer() {
    const running = isRunning();
    els.sendBtn.innerHTML = running ? I.stop : I.send;
    els.sendBtn.classList.toggle('stop', running);
    els.sendBtn.title = running ? t('Hentikan agen') : t('Kirim (Enter)');
    els.input.placeholder = running ? t('Agen sedang bekerja… tekan tombol stop untuk menghentikan') : t('Minta agen melakukan sesuatu…');
    renderModelBtn();
    renderUsage();
  }

  function renderUsage() {
    const u = state.current && state.current.usage;
    els.usage.textContent = u ? t('↑{up} ↓{down} token', { up: fmtK(u.prompt_tokens), down: fmtK(u.completion_tokens) }) : '';
  }

  function badgesHtml(m) {
    if (!m) return '';
    let b = m.tools ? `<span class="badge tools">${t('Alat')}</span>` : `<span class="badge text">${t('Mode teks')}</span>`;
    if (m.vision) b += `<span class="badge vision">${t('Gambar')}</span>`;
    if (m.reasoning) b += `<span class="badge reason">${t('Nalar')}</span>`;
    if (m.code) b += `<span class="badge">${t('Kode')}</span>`;
    if (m.beta) b += '<span class="badge">Beta</span>';
    if (m.deprecated) b += `<span class="badge text">${t('Akan dihapus')}</span>`;
    return `<span class="badges">${b}</span>`;
  }

  function renderModelBtn() {
    const id = currentModelId();
    const m = findModel(id);
    els.modelBtn.classList.toggle('empty', !id);
    els.modelBtn.innerHTML = `${I.chip}<span class="mn">${esc(m ? m.name : id || t('Pilih model'))}</span>${m ? badgesHtml({ tools: m.tools }) : ''}${I.chevronDown}`;
    els.modelBtn.title = id ? `Model: ${id}` : t('Pilih model Venice');
    const textMode = state.settings.toolMode === 'text' || (state.settings.toolMode !== 'native' && m && !m.tools);
    els.modeNote.hidden = !textMode;
    els.modeNote.textContent = textMode ? t('alat via mode teks') : '';
    renderPending(); // the "cannot see images" note depends on the model
  }

  /* ---------------- attachments ---------------- */

  const MAX_ATTACH = 10;
  const MAX_FILE_BYTES = 30 * 1024 * 1024;
  const IMAGE_MAX_SIDE = 1568; // larger images cost more and are scaled down by the model anyway
  const IMAGE_TYPES = /^image\/(png|jpeg|gif|webp|bmp)$/i;
  const IMAGE_EXTS = /\.(png|jpe?g|gif|webp|bmp)$/i;
  let pending = []; // attachments waiting in the composer
  let attachSeq = 0;

  function fmtBytes(n) {
    if (!(n > 0)) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
  }

  function canvasBlob(canvas, type, quality) {
    return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
  }

  /** Scales an image down for the model and makes a small preview. */
  async function prepareImage(file) {
    const bmp = await createImageBitmap(file);
    try {
      const scale = Math.min(1, IMAGE_MAX_SIDE / Math.max(bmp.width, bmp.height));
      const w = Math.max(1, Math.round(bmp.width * scale));
      const h = Math.max(1, Math.round(bmp.height * scale));
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      c.getContext('2d').drawImage(bmp, 0, 0, w, h);
      // Screenshots stay PNG (sharp text); photos and large results become JPEG.
      let blob = /png|bmp|gif/i.test(file.type) || !file.type ? await canvasBlob(c, 'image/png') : null;
      if (!blob || blob.size > 1.5 * 1024 * 1024) {
        const j = document.createElement('canvas');
        j.width = w;
        j.height = h;
        const jx = j.getContext('2d');
        jx.fillStyle = '#ffffff';
        jx.fillRect(0, 0, w, h);
        jx.drawImage(c, 0, 0);
        blob = await canvasBlob(j, 'image/jpeg', 0.88);
      }
      const ts = Math.min(1, 240 / Math.max(w, h));
      const tc = document.createElement('canvas');
      tc.width = Math.max(1, Math.round(w * ts));
      tc.height = Math.max(1, Math.round(h * ts));
      const tx2 = tc.getContext('2d');
      tx2.fillStyle = '#1b1f27';
      tx2.fillRect(0, 0, tc.width, tc.height);
      tx2.drawImage(c, 0, 0, tc.width, tc.height);
      return {
        data: new Uint8Array(await blob.arrayBuffer()),
        mime: blob.type,
        thumb: tc.toDataURL('image/jpeg', 0.8),
        width: bmp.width,
        height: bmp.height,
      };
    } finally {
      bmp.close();
    }
  }

  async function addFiles(files, source) {
    const list = [...(files || [])];
    if (!list.length) return;
    let added = 0;
    for (const file of list) {
      if (pending.length >= MAX_ATTACH) {
        toast(t('Maksimal {n} lampiran per pesan.', { n: MAX_ATTACH }), true);
        break;
      }
      const path = api.pathForFile(file);
      const isImage = IMAGE_TYPES.test(file.type) || IMAGE_EXTS.test(file.name || '');
      let name = file.name || '';
      if (!name || (source === 'paste' && !path && /^image\.(png|jpe?g)$/i.test(name))) {
        const d = new Date();
        const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`;
        name = isImage ? `screenshot-${stamp}${added ? `-${added + 1}` : ''}.png` : `pasted-${stamp}`;
      }
      if (!path && file.size > MAX_FILE_BYTES) {
        toast(t('"{name}" terlalu besar (maksimal {max}).', { name, max: fmtBytes(MAX_FILE_BYTES) }), true);
        continue;
      }
      if (pending.some((a) => a.path && a.path === path)) continue;
      const a = { key: `att${++attachSeq}`, name, path, size: file.size, mime: file.type, kind: isImage ? 'image' : 'file', loading: true };
      pending.push(a);
      added++;
      renderPending();
      try {
        if (isImage) Object.assign(a, await prepareImage(file));
        else if (!path) a.data = new Uint8Array(await file.arrayBuffer());
        a.loading = false;
      } catch {
        if (isImage && path) {
          // Not decodable here (for example a damaged file): pass it on as an ordinary file.
          a.kind = 'file';
          a.loading = false;
        } else {
          pending = pending.filter((x) => x !== a);
          toast(t('"{name}" tidak bisa dibaca.', { name }), true);
        }
      }
      renderPending();
    }
    if (added) els.input.focus();
  }

  function renderPending() {
    els.attachments.hidden = !pending.length;
    if (!pending.length) {
      els.attachments.innerHTML = '';
      return;
    }
    const m = findModel(currentModelId());
    const noVision = m && !m.vision && pending.some((a) => a.kind === 'image');
    els.attachments.innerHTML =
      pending
        .map((a) => {
          const icon = a.thumb ? `<img src="${a.thumb}" alt="">` : `<span class="att-ic">${a.kind === 'image' ? I.image : I.file}</span>`;
          const meta = a.loading ? t('menyiapkan…') : a.width ? `${a.width}×${a.height}` : fmtBytes(a.size);
          return `<div class="att-chip${a.loading ? ' loading' : ''}" data-key="${a.key}" title="${esc(a.path || a.name)}">${icon}<span class="att-text"><span class="att-name">${esc(a.name)}</span><span class="att-meta">${esc(meta)}</span></span><button class="att-x" type="button" data-act="att-remove" title="${t('Hapus lampiran')}">${I.x}</button></div>`;
        })
        .join('') + (noVision ? `<div class="att-warn">${I.alert}<span>${t('Model ini tidak bisa melihat gambar. Agen hanya mendapat lokasi file-nya.')}</span></div>` : '');
  }

  function userAttachmentsHtml(list) {
    if (!Array.isArray(list) || !list.length) return '';
    return `<div class="att-row">${list
      .map((a) => {
        const title = esc(a.path || a.name);
        if (a.thumb) return `<button class="att-open att-thumb" type="button" data-path="${esc(a.path || '')}" title="${title}"><img src="${a.thumb}" alt="${esc(a.name)}"></button>`;
        const icon = a.kind === 'folder' ? I.folder : a.kind === 'image' ? I.image : I.file;
        const meta = a.kind === 'folder' ? t('folder') : fmtBytes(a.size);
        return `<button class="att-open att-file" type="button" data-path="${esc(a.path || '')}" title="${title}"><span class="att-ic">${icon}</span><span class="att-text"><span class="att-name">${esc(a.name)}</span><span class="att-meta">${esc(meta)}</span></span></button>`;
      })
      .join('')}</div>`;
  }

  els.attachBtn.addEventListener('click', () => els.attachInput.click());
  els.attachInput.addEventListener('change', () => {
    addFiles(els.attachInput.files, 'pick');
    els.attachInput.value = '';
  });
  els.attachments.addEventListener('click', (e) => {
    const x = e.target.closest('[data-act="att-remove"]');
    if (!x) return;
    const key = x.closest('.att-chip').dataset.key;
    pending = pending.filter((a) => a.key !== key);
    renderPending();
    els.input.focus();
  });

  /** Files or images on the clipboard become attachments; ordinary text pastes as usual. */
  function handlePaste(e) {
    const cd = e.clipboardData;
    if (!cd) return false;
    const files = [...cd.files];
    if (!files.length) return false;
    // Office copies text together with a picture of it: keep the text then.
    const text = cd.getData('text/plain');
    const realFiles = files.some((f) => api.pathForFile(f));
    if (text && text.trim() && !realFiles) return false;
    e.preventDefault();
    addFiles(files, 'paste');
    return true;
  }
  els.input.addEventListener('paste', handlePaste);
  document.addEventListener('paste', (e) => {
    if (e.target === els.input || e.defaultPrevented) return;
    const el = document.activeElement;
    if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return;
    if (!els.modal.hidden) return;
    if (handlePaste(e)) els.input.focus();
  });

  // Drag and drop anywhere in the window.
  let dragDepth = 0;
  const hasFiles = (e) => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  const setDragging = (on) => {
    els.dropHint.hidden = !on;
    document.body.classList.toggle('dragging-files', on);
  };
  document.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth++;
    setDragging(true);
  });
  document.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  document.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) setDragging(false);
  });
  document.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    setDragging(false);
    addFiles(e.dataTransfer.files, 'drop');
  });

  async function send() {
    if (isRunning()) {
      api.stop(state.current.id);
      return;
    }
    const text = els.input.value.trim();
    if (!text && !pending.length) return;
    if (pending.some((a) => a.loading)) {
      toast(t('Lampiran masih disiapkan…'));
      return;
    }
    if (!state.settings.hasApiKey) {
      toast(t('Masukkan API key Venice dulu di Pengaturan.'), true);
      openSettings();
      return;
    }
    let s = state.current;
    if (!s) {
      if (!state.draftWorkdir) {
        toast(t('Pilih folder proyek dulu.'));
        pickDraftFolder();
        return;
      }
      const model = currentModelId();
      if (!model) {
        toast(t('Pilih model dulu.'));
        openModelPicker();
        return;
      }
      try {
        s = await api.createSession({ workdir: state.draftWorkdir, model, permissionMode: state.settings.permissionMode });
      } catch (e) {
        toast(String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), true);
        return;
      }
      state.current = s;
      await refreshSessions();
      renderAll();
    }
    if (!s.model) {
      toast(t('Pilih model dulu.'));
      openModelPicker();
      return;
    }
    const sent = pending;
    pending = [];
    renderPending();
    els.input.value = '';
    autosize();
    const payload = sent.map(({ name, path, mime, size, data, thumb, width, height }) => ({ name, path, mime, size, data, thumb, width, height }));
    const r = await api.send(s.id, text, payload);
    if (!r.ok) {
      pending = sent.concat(pending);
      renderPending();
      els.input.value = text;
      autosize();
      toast(r.error, true);
      if (r.needsKey) openSettings();
    }
  }

  els.sendBtn.addEventListener('click', send);
  els.input.addEventListener('input', () => {
    autosize();
    updateMention();
  });
  els.input.addEventListener('click', updateMention);
  els.input.addEventListener('blur', () => setTimeout(closeMention, 150));
  els.input.addEventListener('keydown', (e) => {
    if (mentionKey(e)) return;
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (isRunning()) {
        toast(t('Agen masih bekerja. Tunggu selesai atau tekan tombol stop.'));
        return;
      }
      send();
    }
  });

  /* ---------------- sessions ---------------- */

  function renderAll() {
    renderSessionList();
    renderTopbar();
    renderMessages();
    updateComposer();
    renderBanner();
    syncFiles();
  }

  async function openSession(id) {
    const s = await api.getSession(id);
    if (!s) {
      toast(t('Sesi tidak ditemukan.'), true);
      await refreshSessions();
      return;
    }
    state.current = s;
    if (s.running) state.running.add(s.id);
    openTools.clear();
    closedTools.clear();
    renderAll();
    els.input.focus();
  }

  /** An empty session in `workdir`, or in the project that is open now. */
  function newSession(workdir) {
    state.draftWorkdir = (typeof workdir === 'string' && workdir) || currentWorkdir() || state.settings.lastWorkdir || '';
    state.current = null;
    renderAll();
    els.input.focus();
  }

  async function pickDraftFolder() {
    const p = await api.pickFolder(currentWorkdir() || state.settings.lastWorkdir || '');
    if (p) switchProject(p);
  }

  $('#btn-new').addEventListener('click', () => newSession());
  $('#btn-open-project').addEventListener('click', pickDraftFolder);

  /* ---------------- models ---------------- */

  function pickDefaultModel(list) {
    const tools = list.filter((m) => m.tools);
    const pool = tools.length ? tools : list;
    const byTrait = (t) => pool.find((m) => m.traits.includes(t));
    return (byTrait('default_code') || byTrait('most_intelligent') || byTrait('default') || pool[0] || {}).id || '';
  }

  async function loadModels(force) {
    if (!state.settings.hasApiKey) {
      state.models = [];
      state.modelsError = '';
      renderModelList();
      renderModelBtn();
      return;
    }
    state.modelsLoading = true;
    renderModelList();
    const r = await api.listModels({ force });
    state.modelsLoading = false;
    state.models = r.models || [];
    state.modelsError = r.error || '';
    if (!state.settings.defaultModel && state.models.length) {
      const id = pickDefaultModel(state.models);
      if (id) state.settings = await api.setSettings({ defaultModel: id });
    }
    renderModelList();
    renderModelBtn();
  }

  function filteredModels() {
    const q = els.modelSearch.value.trim().toLowerCase();
    if (!q) return state.models;
    return state.models.filter((m) => m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q));
  }

  function renderModelList() {
    if (els.popover.hidden) return;
    if (!state.settings.hasApiKey) {
      els.modelList.innerHTML = `<div class="m-empty">${t('Masukkan API key Venice untuk melihat daftar model.')}<br><button class="btn small primary" type="button" data-mact="settings">${t('Buka Pengaturan')}</button></div>`;
      return;
    }
    if (state.modelsLoading && !state.models.length) {
      els.modelList.innerHTML = `<div class="m-empty"><span class="spinner" style="display:inline-block"></span> ${t('Memuat model…')}</div>`;
      return;
    }
    let html = '';
    if (state.modelsError) html += `<div class="m-empty bad">${esc(state.modelsError)}</div>`;
    const list = filteredModels();
    const sel = currentModelId();
    if (state.modelKb >= list.length) state.modelKb = list.length - 1;
    html += list
      .map((m, i) => {
        const ctx = m.context ? t('{n}K konteks', { n: Math.round(m.context / 1000) }) : '';
        return `<button class="m-row${m.id === sel ? ' sel' : ''}${i === state.modelKb ? ' kb' : ''}" type="button" data-model="${esc(m.id)}">
          <div class="m-top"><span class="m-name">${esc(m.name)}</span>${badgesHtml(m)}<span class="m-ctx">${ctx}</span></div>
          <div class="m-id">${esc(m.id)}</div></button>`;
      })
      .join('');
    if (!list.length && !state.modelsError) html += `<div class="m-empty">${t('Tidak ada model yang cocok.')}</div>`;
    els.modelList.innerHTML = html;
    const kb = $('.m-row.kb', els.modelList);
    if (kb) kb.scrollIntoView({ block: 'nearest' });
  }

  function openModelPicker() {
    const r = els.modelBtn.getBoundingClientRect();
    els.popover.hidden = false;
    const w = els.popover.offsetWidth;
    els.popover.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - w - 8))}px`;
    els.popover.style.bottom = `${window.innerHeight - r.top + 8}px`;
    els.popover.style.top = 'auto';
    els.modelSearch.value = '';
    state.modelKb = -1;
    renderModelList();
    els.modelSearch.focus();
    if (state.settings.hasApiKey && !state.models.length && !state.modelsLoading) loadModels(false);
  }

  function closeModelPicker() {
    els.popover.hidden = true;
  }

  async function selectModel(id) {
    id = String(id || '').trim();
    if (!id) return;
    closeModelPicker();
    if (state.current) {
      const s = await api.updateSession(state.current.id, { model: id });
      if (s) state.current.model = s.model;
    }
    state.settings = await api.setSettings({ defaultModel: id });
    renderModelBtn();
    const m = findModel(id);
    toast(`Model: ${m ? m.name : id}${m && !m.tools ? t(' (mode alat berbasis teks)') : ''}`);
    els.input.focus();
  }

  els.modelBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (els.popover.hidden) openModelPicker();
    else closeModelPicker();
  });
  els.modelList.addEventListener('click', (e) => {
    const row = e.target.closest('[data-model]');
    if (row) selectModel(row.dataset.model);
    if (e.target.closest('[data-mact="settings"]')) {
      closeModelPicker();
      openSettings();
    }
  });
  els.modelSearch.addEventListener('input', () => {
    state.modelKb = 0;
    renderModelList();
  });
  els.modelSearch.addEventListener('keydown', (e) => {
    const list = filteredModels();
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      state.modelKb = Math.min(list.length - 1, state.modelKb + 1);
      renderModelList();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      state.modelKb = Math.max(0, state.modelKb - 1);
      renderModelList();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const m = list[Math.max(0, state.modelKb)];
      if (m) selectModel(m.id);
    }
  });
  els.modelRefresh.addEventListener('click', () => loadModels(true));
  els.modelManualBtn.addEventListener('click', () => selectModel(els.modelManual.value));
  els.modelManual.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') selectModel(els.modelManual.value);
  });
  document.addEventListener('mousedown', (e) => {
    if (!els.popover.hidden && !els.popover.contains(e.target) && !els.modelBtn.contains(e.target)) closeModelPicker();
  });

  /* ---------------- API balance ---------------- */

  function money(v) {
    const digits = v !== 0 && Math.abs(v) < 1 ? 3 : 2;
    return `${v < 0 ? '-' : ''}$${Math.abs(v).toFixed(digits)}`;
  }

  function plain(v) {
    return String(Math.round(v * 100) / 100);
  }

  /** Text for the balance box: { amount, detail, title, dim }. */
  function balanceView(b) {
    const credits = (b.bundledCredits || 0) + (b.earnedCredits || 0);
    const hasCredits = b.bundledCredits !== null || b.earnedCredits !== null;
    const parts = [];
    if (b.usd !== null) parts.push(`USD ${money(b.usd)}`);
    if (b.diem !== null && (b.diem || b.diemAllocation)) parts.push(`DIEM ${plain(b.diem)}${b.diemAllocation ? `/${plain(b.diemAllocation)}` : ''}`);
    if (hasCredits) parts.push(t('Kredit {amount}', { amount: money(credits) }));

    if (b.status === 'empty') {
      return {
        amount: t('Saldo habis'),
        detail: b.source === 'endpoint' ? parts.join(' · ') || t('Isi saldo di venice.ai') : t('Isi saldo, lalu kirim pesan lagi'),
        title: t('Venice menolak permintaan karena saldo atau kredit API tidak cukup (402). Klik ikon panah untuk mengisi saldo di venice.ai.'),
      };
    }
    if (b.status === 'ok' && b.source === 'endpoint') {
      return {
        amount: b.total !== null ? money(b.total) : '–',
        detail: parts.join(' · '),
        title: t('Rincian dari Venice (Admin API key).'),
      };
    }
    if (b.status === 'ok') {
      const total = (b.usd || 0) + (b.diem || 0);
      return {
        amount: money(total),
        detail: `${t('USD + DIEM, per permintaan terakhir')}${b.diem ? ` · DIEM ${plain(b.diem)}` : ''}`,
        title: [
          t('Saldo USD dan DIEM sebelum permintaan terakhir ke model, dibaca dari jawaban Venice.'),
          t('Kredit bulanan langganan tidak terlihat dengan API key biasa. Untuk rincian lengkap, pakai Admin API key.'),
        ].join('\n'),
      };
    }
    if (b.status === 'error') {
      return { amount: t('Gagal memuat'), detail: (b.error || '').slice(0, 80), title: b.error || '', dim: true };
    }
    return {
      amount: t('Belum diketahui'),
      detail: t('Terlihat setelah agen memanggil model'),
      title: t('Venice hanya memberi rincian saldo untuk Admin API key. Dengan API key biasa, saldo dibaca dari jawaban model setiap kali agen bekerja.'),
      dim: true,
    };
  }

  function renderBalance() {
    const b = state.balance;
    if (!state.settings.hasApiKey || !b || b.status === 'none') {
      els.balance.hidden = true;
      return;
    }
    els.balance.hidden = false;
    const v = balanceView(b);
    els.balance.classList.toggle('empty', b.status === 'empty');
    els.balanceAmount.textContent = v.amount;
    els.balanceAmount.classList.toggle('dim', !!v.dim);
    els.balanceDetail.textContent = v.detail;
    els.balance.title = `${v.title}${b.at ? `\n${t('Diperbarui {when}.', { when: timeAgo(b.at) })}` : ''}`;
    els.balanceRefresh.classList.toggle('spin', state.balanceLoading);
  }

  async function loadBalance(force) {
    if (!state.settings.hasApiKey) {
      state.balance = null;
      renderBalance();
      return null;
    }
    state.balanceLoading = true;
    renderBalance();
    try {
      state.balance = await api.getBalance({ force });
    } finally {
      state.balanceLoading = false;
      renderBalance();
    }
    return state.balance;
  }

  els.balanceRefresh.addEventListener('click', async () => {
    const b = await loadBalance(true);
    if (b && b.adminRequired && b.source !== 'endpoint') {
      toast(t('Rincian saldo hanya tersedia untuk Admin API key. Dengan key biasa, saldo diperbarui setiap kali agen memanggil model.'));
    }
  });
  $('#balance-topup').addEventListener('click', () => api.openExternal(TOPUP_URL));

  let lastFocusBalance = 0;
  window.addEventListener('focus', () => {
    // Coming back from topping up in the browser: ask again (main skips it for ordinary keys).
    if (!state.settings.hasApiKey || Date.now() - lastFocusBalance < 60000) return;
    lastFocusBalance = Date.now();
    loadBalance(false);
  });

  /* ---------------- banner ---------------- */

  function renderBanner() {
    if (state.settings.hasApiKey) {
      els.banner.hidden = true;
      return;
    }
    els.banner.hidden = false;
    els.banner.innerHTML = `${I.key}<span>${t('API key Venice belum diatur. Anda bisa memasukkannya kapan saja; tanpa key, agen belum bisa bekerja.')}</span><button class="btn small primary" type="button">${t('Atur API key')}</button>`;
    $('button', els.banner).onclick = openSettings;
  }

  /* ---------------- settings ---------------- */

  const f = (id) => document.getElementById(id);
  let clearKey = false;

  function openSettings() {
    const s = state.settings;
    clearKey = false;
    f('set-apikey').value = '';
    f('set-apikey').type = 'password';
    f('set-apikey').placeholder = s.hasApiKey ? t('Tersimpan ({preview}). Kosongkan jika tidak diganti.', { preview: s.apiKeyPreview }) : t('Tempel API key Venice di sini');
    setKeyStatus();
    f('set-language').value = s.language === 'en' ? 'en' : 'id';
    f('set-baseurl').value = s.baseUrl || '';
    f('set-perm').value = normMode(s.permissionMode);
    f('set-toolmode').value = s.toolMode || 'auto';
    f('set-shell').value = s.shell || 'powershell';
    f('set-maxsteps').value = s.maxSteps || 50;
    f('set-temp').value = s.temperature ?? '';
    f('set-maxtokens').value = s.maxTokens ?? '';
    f('set-websearch').value = s.webSearch || 'off';
    f('set-venice-prompt').checked = !!s.includeVeniceSystemPrompt;
    f('set-browser-enabled').checked = s.browserEnabled !== false;
    f('set-headless').checked = !!s.browserHeadless;
    f('set-browser').value = s.browserChannel || 'msedge';
    f('set-browserpath').value = s.browserPath || '';
    f('set-instructions').value = s.customInstructions || '';
    f('set-memory').checked = s.projectMemory !== false;
    f('set-autoupdate').checked = s.autoUpdate !== false;
    f('set-update-result').textContent = '';
    f('set-test-result').textContent = '';
    els.modal.hidden = false;
    setTimeout(() => (s.hasApiKey ? f('set-baseurl') : f('set-apikey')).focus(), 30);
  }

  function setKeyStatus() {
    const s = state.settings;
    const el = f('set-apikey-status');
    el.className = 'muted';
    if (clearKey) {
      el.textContent = t('API key akan dihapus saat Anda menekan Simpan.');
      el.className = 'bad';
    } else if (s.hasApiKey) {
      el.textContent = s.apiKeyFromEnv
        ? t('Memakai VENICE_API_KEY dari environment variable.')
        : s.keyEncrypted
          ? t('Key tersimpan di komputer ini (terenkripsi oleh Windows).')
          : t('Key tersimpan di komputer ini.');
    } else {
      el.textContent = t('Belum ada API key. Dapatkan di venice.ai → Settings → API. Bisa diisi kapan saja.');
    }
  }

  function collectSettings() {
    const out = {
      language: f('set-language').value,
      baseUrl: f('set-baseurl').value.trim() || 'https://api.venice.ai/api/v1',
      permissionMode: f('set-perm').value,
      toolMode: f('set-toolmode').value,
      shell: f('set-shell').value,
      maxSteps: Math.max(1, Math.min(500, parseInt(f('set-maxsteps').value, 10) || 50)),
      temperature: f('set-temp').value.trim(),
      maxTokens: f('set-maxtokens').value.trim(),
      webSearch: f('set-websearch').value,
      includeVeniceSystemPrompt: f('set-venice-prompt').checked,
      browserEnabled: f('set-browser-enabled').checked,
      browserHeadless: f('set-headless').checked,
      browserChannel: f('set-browser').value,
      browserPath: f('set-browserpath').value.trim(),
      customInstructions: f('set-instructions').value,
      projectMemory: f('set-memory').checked,
      autoUpdate: f('set-autoupdate').checked,
    };
    const key = f('set-apikey').value.trim();
    if (key) out.apiKey = key;
    else if (clearKey) out.apiKey = '';
    return out;
  }

  async function saveSettings({ close }) {
    const partial = collectSettings();
    const keyChanged = 'apiKey' in partial || partial.baseUrl !== state.settings.baseUrl;
    const langChanged = partial.language !== state.settings.language;
    state.settings = await api.setSettings(partial);
    if (close && langChanged) {
      // Every piece of text is rebuilt in the new language.
      window.location.reload();
      return keyChanged;
    }
    clearKey = false;
    f('set-apikey').value = '';
    f('set-apikey').placeholder = state.settings.hasApiKey ? t('Tersimpan ({preview}). Kosongkan jika tidak diganti.', { preview: state.settings.apiKeyPreview }) : t('Tempel API key Venice di sini');
    setKeyStatus();
    renderBanner();
    renderTopbar();
    renderBalance();
    if (keyChanged) {
      state.models = [];
      state.modelsError = '';
    }
    if (close) {
      els.modal.hidden = true;
      toast(t('Pengaturan disimpan.'));
      if (keyChanged) loadModels(true);
      else renderModelBtn();
    }
    return keyChanged;
  }

  f('set-apikey-show').addEventListener('click', () => {
    const i = f('set-apikey');
    i.type = i.type === 'password' ? 'text' : 'password';
    f('set-apikey-show').textContent = i.type === 'password' ? t('Lihat') : t('Sembunyikan');
  });
  f('set-apikey-clear').addEventListener('click', () => {
    f('set-apikey').value = '';
    clearKey = true;
    setKeyStatus();
  });
  f('set-apikey').addEventListener('input', () => {
    if (f('set-apikey').value) clearKey = false;
    setKeyStatus();
  });
  f('set-test').addEventListener('click', async () => {
    const out = f('set-test-result');
    out.className = 'muted';
    out.textContent = t('Menghubungi Venice…');
    await saveSettings({ close: false });
    if (!state.settings.hasApiKey) {
      out.className = 'bad';
      out.textContent = t('Isi API key dulu.');
      return;
    }
    const r = await api.listModels({ force: true });
    state.models = r.models || [];
    state.modelsError = r.error || '';
    if (r.error) {
      out.className = 'bad';
      out.textContent = r.error;
    } else {
      const tools = state.models.filter((m) => m.tools).length;
      out.className = 'ok';
      out.textContent = t('Terhubung. {n} model teks, {tools} mendukung tool calling bawaan.', { n: state.models.length, tools });
      if (!state.settings.defaultModel && state.models.length) {
        state.settings = await api.setSettings({ defaultModel: pickDefaultModel(state.models) });
      }
      const b = await loadBalance(false);
      if (b && b.source === 'endpoint') {
        out.textContent += ` ${b.status === 'empty' ? t('Saldo API habis.') : t('Saldo API: {amount}.', { amount: money(b.total || 0) })}`;
        if (b.status === 'empty') out.className = 'bad';
      } else if (b && b.status === 'empty') {
        out.textContent += ` ${t('Saldo API habis.')}`;
        out.className = 'bad';
      } else if (b && b.adminRequired) {
        out.textContent += ` ${t('Saldo terlihat setelah agen memanggil model (rincian lengkap butuh Admin API key).')}`;
      }
    }
    renderModelBtn();
  });
  f('settings-save').addEventListener('click', () => saveSettings({ close: true }));
  els.modal.addEventListener('click', (e) => {
    if (e.target === els.modal || e.target.closest('[data-close]')) els.modal.hidden = true;
  });
  $('#btn-settings').addEventListener('click', openSettings);

  /* ---------------- columns ---------------- */

  const COLS = {
    left: { css: '--side-w', off: 'side-off', width: 'sidebarWidth', hidden: 'sidebarHidden', base: 264, min: 190, max: 480 },
    right: { css: '--files-w', off: 'files-off', width: 'filesWidth', hidden: 'filesHidden', base: 270, min: 190, max: 640 },
  };
  const CHAT_MIN = 420;

  /** Applies the saved widths, shrinking the columns when the window is too narrow for them. */
  function applyColumns() {
    const w = {};
    for (const [side, c] of Object.entries(COLS)) {
      const hidden = !!state.settings[c.hidden];
      els.app.classList.toggle(c.off, hidden);
      w[side] = hidden ? 0 : Math.max(c.min, Math.min(c.max, Number(state.settings[c.width]) || c.base));
    }
    for (const side of ['right', 'left']) {
      const over = w.left + w.right + CHAT_MIN - window.innerWidth;
      if (over > 0 && w[side]) w[side] = Math.max(COLS[side].min, w[side] - over);
    }
    for (const [side, c] of Object.entries(COLS)) {
      if (w[side]) els.app.style.setProperty(c.css, `${w[side]}px`);
      const split = $(`#split-${side}`);
      split.setAttribute('aria-valuenow', String(Math.round(w[side])));
    }
    return w;
  }

  function saveColumns(changes) {
    Object.assign(state.settings, changes);
    applyColumns();
    api.setSettings(changes);
  }

  function toggleColumn(side) {
    saveColumns({ [COLS[side].hidden]: !state.settings[COLS[side].hidden] });
    if (side === 'right') syncFiles();
  }

  for (const [side, c] of Object.entries(COLS)) {
    const split = $(`#split-${side}`);
    const widthAt = (x) => (side === 'left' ? x : window.innerWidth - x);
    split.addEventListener('pointerdown', (e) => {
      if (e.button) return;
      e.preventDefault();
      split.setPointerCapture(e.pointerId);
      split.classList.add('active');
      document.body.classList.add('resizing');
      const before = state.settings[c.width];
      let last = widthAt(e.clientX);
      const move = (ev) => {
        last = widthAt(ev.clientX);
        state.settings[c.width] = Math.max(c.min, Math.min(c.max, Math.round(last)));
        applyColumns();
      };
      const up = () => {
        split.removeEventListener('pointermove', move);
        split.removeEventListener('pointerup', up);
        split.removeEventListener('pointercancel', up);
        split.classList.remove('active');
        document.body.classList.remove('resizing');
        // Dragged almost to the edge: hide the column and keep its earlier width.
        if (last < c.min * 0.55) saveColumns({ [c.width]: before || 0, [c.hidden]: true });
        else saveColumns({ [c.width]: state.settings[c.width] });
      };
      split.addEventListener('pointermove', move);
      split.addEventListener('pointerup', up);
      split.addEventListener('pointercancel', up);
    });
    split.addEventListener('dblclick', () => saveColumns({ [c.width]: 0 }));
    split.addEventListener('keydown', (e) => {
      const dir = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
      if (!dir) return;
      e.preventDefault();
      const now = applyColumns()[side];
      saveColumns({ [c.width]: Math.max(c.min, Math.min(c.max, now + dir * 20 * (side === 'left' ? 1 : -1))) });
    });
  }
  window.addEventListener('resize', applyColumns);
  $('#toggle-sidebar').addEventListener('click', () => toggleColumn('left'));
  $('#toggle-files').addEventListener('click', () => toggleColumn('right'));

  /* ---------------- project files ---------------- */

  const NOTE_FILES = ['VENICE.md', 'AGENTS.md', 'CLAUDE.md'];
  const files = { root: '', dirs: new Map(), open: new Set(), preview: null, error: '', timer: 0, seq: 0 };

  /** Shows the files of the current project; reloads them only when the project changed. */
  function syncFiles() {
    const root = currentWorkdir();
    if (state.settings.filesHidden || samePath(root, files.root)) {
      if (!root) renderFiles();
      return;
    }
    Object.assign(files, { root, dirs: new Map(), open: new Set(), preview: null, error: '' });
    els.filesBody.scrollTop = 0;
    renderFiles();
    loadFiles();
  }

  async function loadFiles() {
    const { root } = files;
    if (!root) return;
    const seq = ++files.seq;
    const rels = ['', ...files.open];
    const results = await Promise.all(rels.map((rel) => api.listProjectDir(root, rel)));
    if (seq !== files.seq || root !== files.root) return; // another project was opened meanwhile
    const dirs = new Map();
    results.forEach((r, i) => (r.ok ? dirs.set(rels[i], r) : files.open.delete(rels[i])));
    files.error = results[0].ok ? '' : results[0].error;
    const same = JSON.stringify([...dirs]) === JSON.stringify([...files.dirs]);
    files.dirs = dirs;
    if (!same || files.error) renderFiles();
  }

  /** After the agent changed something: one reload for a burst of changes. */
  function refreshFilesSoon() {
    clearTimeout(files.timer);
    files.timer = setTimeout(() => {
      if (state.settings.filesHidden) return;
      loadFiles();
      if (files.preview) openPreview(files.preview.rel, true);
    }, 500);
  }

  function fileRows(rel, depth) {
    const dir = files.dirs.get(rel);
    if (!dir) return '';
    let html = dir.entries
      .map((e) => {
        const open = e.dir && files.open.has(e.rel);
        const note = !depth && NOTE_FILES.includes(e.name);
        const icon = e.dir ? (open ? I.folderOpen : I.folder) : note ? I.note : /\.(png|jpe?g|gif|webp|bmp|svg|ico)$/i.test(e.name) ? I.image : I.file;
        return `<div class="f-row${e.dir ? ' dir' : ''}${open ? ' open' : ''}${note ? ' note' : ''}" style="--d:${depth}" data-rel="${esc(e.rel)}" data-dir="${e.dir ? 1 : ''}" role="treeitem" tabindex="0" title="${esc(e.rel)}"><span class="f-chev">${e.dir ? I.chevronRight : ''}</span><span class="f-ic">${icon}</span><span class="f-name">${esc(e.name)}</span><button class="f-at" type="button" data-fact="mention" title="${t('Sebut di chat')}">${I.at}</button></div>${open ? fileRows(e.rel, depth + 1) : ''}`;
      })
      .join('');
    if (dir.more) html += `<div class="f-msg">${t('+{n} lainnya', { n: dir.more })}</div>`;
    return html;
  }

  function renderFiles() {
    els.filesTitle.textContent = files.root ? basename(files.root) : t('File proyek');
    els.filesTitle.title = files.root;
    if (!files.root) {
      els.filesBody.innerHTML = `<div class="f-msg">${t('Buka folder proyek untuk melihat file-nya di sini.')}</div>`;
      return;
    }
    if (files.preview) {
      renderPreview();
      return;
    }
    const top = files.dirs.get('');
    if (files.error) {
      els.filesBody.innerHTML = `<div class="f-msg">${esc(files.error)}</div>`;
      return;
    }
    if (!top) return;
    const hasNotes = top.entries.some((e) => NOTE_FILES.includes(e.name));
    els.filesBody.innerHTML =
      (hasNotes || !top.entries.length ? '' : `<button class="f-note-new" type="button" data-fact="make-notes">${I.note}<span>${t('Buat catatan proyek (VENICE.md)')}</span></button>`) +
      (fileRows('', 0) || `<div class="f-msg">${t('Folder ini masih kosong.')}</div>`);
  }

  async function openPreview(rel, refresh = false) {
    const { root } = files;
    const r = await api.previewProjectFile(root, rel);
    if (root !== files.root || (refresh && (!files.preview || files.preview.rel !== rel))) return;
    if (!r.ok) {
      files.preview = null;
      if (!refresh) toast(t('File tidak bisa dibuka: {error}', { error: r.error }), true);
      renderFiles();
      return;
    }
    if (refresh && files.preview.text === r.text && files.preview.size === r.size) return;
    files.preview = r;
    const top = els.filesBody.scrollTop;
    renderFiles();
    els.filesBody.scrollTop = refresh ? top : 0;
  }

  function renderPreview() {
    const p = files.preview;
    let body;
    if (p.kind === 'image') body = `<img class="f-img" src="${p.dataUrl}" alt="${esc(p.rel)}">`;
    else if (p.kind === 'text') body = /\.(md|markdown)$/i.test(p.rel) ? `<div class="md f-md">${MD.render(p.text)}</div>` : `<pre class="f-text">${esc(p.text)}</pre>`;
    else body = `<div class="f-msg">${p.damaged ? t('Gambar ini rusak dan tidak bisa ditampilkan.') : t('File ini tidak bisa ditampilkan di sini ({size}).', { size: fmtBytes(p.size) || '0 B' })}</div>`;
    if (p.truncated) body += `<div class="f-msg">${t('Hanya bagian awal yang ditampilkan.')}</div>`;
    els.filesBody.innerHTML = `<div class="f-prev-head"><button class="icon-btn sm" type="button" data-fact="back" title="${t('Kembali ke daftar file')}">${I.arrowLeft}</button><span class="f-name" title="${esc(p.rel)}">${esc(basename(p.rel))}</span><button class="icon-btn sm" type="button" data-fact="mention" title="${t('Sebut di chat')}">${I.at}</button><button class="icon-btn sm" type="button" data-fact="external" title="${t('Buka dengan aplikasi bawaan')}">${I.external}</button></div>${body}`;
  }

  async function toggleDir(rel) {
    if (files.open.has(rel)) {
      for (const o of [...files.open]) if (o === rel || o.startsWith(`${rel}/`)) files.open.delete(o);
      renderFiles();
      return;
    }
    const { root } = files;
    const r = await api.listProjectDir(root, rel);
    if (root !== files.root) return;
    if (!r.ok) {
      toast(r.error, true);
      return;
    }
    files.dirs.set(rel, r);
    files.open.add(rel);
    renderFiles();
  }

  const mentionText = (rel) => (/\s/.test(rel) ? `@"${rel}"` : `@${rel}`);

  /** Puts @file into the message, at the cursor. */
  function insertMention(rel) {
    const i = els.input;
    const before = i.value.slice(0, i.selectionStart);
    const gap = before && !/\s$/.test(before) ? ' ' : '';
    i.setRangeText(`${gap}${mentionText(rel)} `, i.selectionStart, i.selectionEnd, 'end');
    autosize();
    i.focus();
  }

  els.filesBody.addEventListener('click', (e) => {
    const link = e.target.closest('a[href]');
    if (link) {
      e.preventDefault();
      if (/^https?:/i.test(link.getAttribute('href'))) api.openExternal(link.getAttribute('href'));
      return;
    }
    const copy = e.target.closest('.copy-btn');
    if (copy) {
      navigator.clipboard.writeText(copy.closest('.code-block').querySelector('code').textContent);
      copy.textContent = t('Tersalin');
      return;
    }
    const row = e.target.closest('.f-row');
    const act = e.target.closest('[data-fact]');
    if (act) {
      const kind = act.dataset.fact;
      if (kind === 'mention') insertMention(row ? row.dataset.rel : files.preview.rel);
      else if (kind === 'external') api.openPath(files.preview.path);
      else if (kind === 'back') {
        files.preview = null;
        renderFiles();
      } else if (kind === 'make-notes') {
        if (els.input.value.trim()) {
          toast(t('Kirim atau kosongkan dulu pesan yang sedang ditulis.'));
          return;
        }
        els.input.value = t('Pelajari folder proyek ini, lalu tulis VENICE.md: proyek ini tentang apa, cara menjalankan dan mengujinya, file dan keputusan penting, status sekarang, dan langkah berikutnya.');
        autosize();
        els.input.focus();
      }
      return;
    }
    if (!row) return;
    if (row.dataset.dir) toggleDir(row.dataset.rel);
    else openPreview(row.dataset.rel);
  });
  els.filesBody.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.classList.contains('f-row')) {
      e.preventDefault();
      e.target.click();
    }
  });
  $('#files-refresh').addEventListener('click', () => {
    loadFiles();
    if (files.preview) openPreview(files.preview.rel, true);
  });
  $('#files-explorer').addEventListener('click', () => files.root && api.openPath(files.root));
  window.addEventListener('focus', refreshFilesSoon);

  /* ---------------- @file in the message ---------------- */

  const mention = { items: [], kb: 0, start: 0, seq: 0 };

  function closeMention() {
    mention.seq++;
    mention.items = [];
    els.mention.hidden = true;
  }

  async function updateMention() {
    const i = els.input;
    const m = i.selectionStart === i.selectionEnd && /(?:^|\s)@([^\s@"]*)$/.exec(i.value.slice(0, i.selectionStart));
    const root = currentWorkdir();
    if (!m || !root) {
      closeMention();
      return;
    }
    const seq = ++mention.seq;
    const start = i.selectionStart - m[1].length - 1;
    const found = await api.searchProjectFiles(root, m[1]);
    if (seq !== mention.seq) return;
    Object.assign(mention, { items: found, kb: 0, start });
    renderMention();
  }

  function renderMention() {
    els.mention.hidden = !mention.items.length;
    els.mention.innerHTML = mention.items
      .map((rel, n) => {
        const cut = rel.lastIndexOf('/');
        return `<button class="mn-row${n === mention.kb ? ' kb' : ''}" type="button" role="option" data-n="${n}"><span>${esc(rel.slice(cut + 1))}</span><span class="mn-dir">${esc(cut > 0 ? rel.slice(0, cut) : '')}</span></button>`;
      })
      .join('');
    const row = els.mention.querySelector('.kb');
    if (row) row.scrollIntoView({ block: 'nearest' });
  }

  function pickMention(n) {
    const rel = mention.items[n];
    if (!rel) return;
    els.input.setRangeText(`${mentionText(rel)} `, mention.start, els.input.selectionStart, 'end');
    closeMention();
    autosize();
    els.input.focus();
  }

  /** Keys for the open file list. Returns true when the key was used. */
  function mentionKey(e) {
    if (els.mention.hidden || !mention.items.length) return false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      mention.kb = (mention.kb + (e.key === 'ArrowDown' ? 1 : -1) + mention.items.length) % mention.items.length;
      renderMention();
    } else if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') pickMention(mention.kb);
    else if (e.key === 'Escape') closeMention();
    else return false;
    e.preventDefault();
    e.stopPropagation();
    return true;
  }
  els.mention.addEventListener('mousedown', (e) => {
    const row = e.target.closest('.mn-row');
    if (!row) return;
    e.preventDefault();
    pickMention(Number(row.dataset.n));
  });

  /* ---------------- updates ---------------- */

  let installAfterDownload = false;

  function renderUpdate() {
    const u = state.update;
    if (!u) return;
    const has = ['available', 'downloading', 'ready'].includes(u.status);
    els.updatePill.hidden = !has;
    if (has) {
      const pct = u.size ? Math.min(100, Math.floor((u.received / u.size) * 100)) : 0;
      els.updatePill.innerHTML = `${I.update}<span>${u.status === 'downloading' ? t('Mengunduh {pct}%', { pct }) : t('Update {v}', { v: esc(u.latest) })}</span>`;
      els.updatePill.title = t('Versi {v} tersedia. Klik untuk memperbarui.', { v: u.latest });
      renderUpdateModal(u, pct);
    } else els.updateModal.hidden = true;
    const out = f('set-update-result');
    if (out.dataset.asked) {
      const text = {
        checking: t('Memeriksa…'),
        current: t('Sudah versi terbaru ({v}).', { v: u.version }),
        error: u.error,
        available: t('Versi {v} tersedia. Klik untuk memperbarui.', { v: u.latest }),
      };
      out.textContent = text[u.status] || '';
      out.className = u.status === 'error' ? 'bad' : u.status === 'checking' ? 'muted' : 'ok';
    }
    if (u.status === 'ready' && installAfterDownload && !state.running.size) {
      installAfterDownload = false;
      installUpdate();
    }
  }

  function renderUpdateModal(u, pct) {
    const notes = window.I18n.getLang() === 'en' ? u.notesEn : u.notes;
    let status = '';
    if (u.status === 'downloading') status = `<div class="up-bar"><i style="width:${pct}%"></i></div><div class="muted tiny">${fmtBytes(u.received) || '0 B'} / ${fmtBytes(u.size)}</div>`;
    else if (u.status === 'ready' && state.running.size) status = `<div class="up-ver">${t('Agen masih bekerja')}</div><div class="muted">${t('Update sudah diunduh dan dipasang begitu agen selesai. Anda juga bisa memasangnya sekarang; pekerjaan agen akan dihentikan.')}</div>`;
    if (u.error) status += `<div class="bad">${esc(u.error)}</div>`;
    els.updateBody.innerHTML = `<div class="up-ver">${esc(u.version)} → ${esc(u.latest)}</div>
      ${notes ? `<div class="up-notes">${esc(notes)}</div>` : ''}${status}
      <div class="muted tiny">${u.portable ? t('Aplikasi menutup sebentar lalu terbuka lagi. Pengaturan dan sesi tetap tersimpan.') : t('Aplikasi menutup sebentar lalu terbuka lagi. Jika Windows meminta izin, klik Yes. Pengaturan dan sesi tetap tersimpan.')}</div>`;
    els.updateGo.disabled = u.status === 'downloading' || !u.supported;
    els.updateGo.textContent = u.status === 'downloading' ? t('Mengunduh…') : u.status === 'ready' ? t('Pasang sekarang') : t('Perbarui ({size})', { size: fmtBytes(u.size) });
  }

  async function installUpdate() {
    toast(t('Memasang update…'));
    const r = await api.installUpdate();
    if (!r.ok) toast(r.error, true);
  }

  els.updatePill.addEventListener('click', () => (els.updateModal.hidden = false));
  els.updateGo.addEventListener('click', () => {
    if (state.update.status === 'ready') installUpdate();
    else {
      installAfterDownload = true;
      api.downloadUpdate();
    }
  });
  els.updateModal.addEventListener('click', (e) => {
    if (e.target === els.updateModal || e.target.closest('[data-close]')) els.updateModal.hidden = true;
  });
  f('set-update-check').addEventListener('click', () => {
    f('set-update-result').dataset.asked = '1';
    api.checkUpdate();
  });
  f('set-update-result').addEventListener('click', () => {
    if (els.updatePill.hidden) return;
    els.modal.hidden = true;
    els.updateModal.hidden = false;
  });

  /* ---------------- keyboard ---------------- */

  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey && !e.altKey && e.key.toLowerCase() === 'b') {
      e.preventDefault();
      toggleColumn(e.shiftKey ? 'right' : 'left');
    }
    if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'o') {
      e.preventDefault();
      pickDraftFolder();
    }
    if (e.key === 'Escape') {
      if (!els.popover.hidden) closeModelPicker();
      else if (!els.updateModal.hidden) els.updateModal.hidden = true;
      else if (!els.modal.hidden) els.modal.hidden = true;
    }
    if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 'n') {
      e.preventDefault();
      newSession();
    }
    if (e.ctrlKey && e.key === ',') {
      e.preventDefault();
      openSettings();
    }
  });

  /* ---------------- start ---------------- */

  async function init() {
    state.settings = await api.getSettings();
    window.I18n.setLang(state.settings.language);
    translateDom();
    fillIcons();
    state.draftWorkdir = state.settings.lastWorkdir || '';
    applyColumns();
    await refreshSessions();
    renderAll();
    els.input.focus();
    if (state.settings.hasApiKey) {
      loadModels(false);
      loadBalance(false);
    }
    api.appInfo().then((info) => {
      $('#app-info').textContent = t('Versi {v} · data: {dir}', { v: info.version, dir: info.userData });
      if (state.settings.lastVersion !== info.version) {
        if (state.settings.lastVersion) toast(t('Venice Agent diperbarui ke versi {v}.', { v: info.version }));
        api.setSettings({ lastVersion: info.version });
      }
    });
    api.updateState().then((u) => {
      state.update = u;
      renderUpdate();
    });
    setInterval(() => {
      if (!document.querySelector('.s-rename')) renderSessionList();
      renderBalance();
    }, 60000);
  }

  init();
})();
