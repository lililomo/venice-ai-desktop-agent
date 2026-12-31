'use strict';

/*
 * Launches the real desktop app against the mock API and walks through the main flow,
 * saving screenshots.  node test/e2e-ui.js [output-folder]
 * The phases run side by side, each with its own app; E2E_PHASE=7 runs only that one.
 */
const { _electron: electron } = require('playwright-core');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createMockServer } = require('./mock-venice');

const outDir = process.argv[2] || path.join(os.tmpdir(), 'venice-agent-e2e');
fs.mkdirSync(outDir, { recursive: true });

const PHASES = [1, 2, 3, 4, 5, 6, 7];
const phase = (n) => process.env.E2E_PHASE === String(n);

async function runPhases() {
  const { spawn } = require('child_process');
  const queue = [...PHASES];
  let failed = 0;
  const worker = async () => {
    for (let n = queue.shift(); n; n = queue.shift()) {
      const code = await new Promise((resolve) => {
        let out = '';
        const c = spawn(process.execPath, [__filename, outDir], { env: { ...process.env, E2E_PHASE: String(n) } });
        c.stdout.on('data', (d) => (out += d));
        c.stderr.on('data', (d) => (out += d));
        c.on('close', (x) => {
          console.log(`— bagian ${n}\n${out.trim()}`);
          resolve(x);
        });
      });
      if (code) failed++;
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  console.log(failed ? `\nGAGAL: ${failed} bagian` : `\nSemua langkah UI berhasil. Screenshot: ${outDir}`);
  process.exit(failed ? 1 : 0);
}

async function launch(settings, env = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'venice-agent-data-'));
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify(settings));
  // VENICE_AGENT_EXE=dist\win-unpacked\Venice Agent.exe tests the packaged build instead.
  const packaged = process.env.VENICE_AGENT_EXE;
  const app = await electron.launch({
    executablePath: packaged || require('electron'),
    args: packaged ? [] : [path.join(__dirname, '..')],
    env: { ...process.env, VENICE_AGENT_DATA_DIR: dataDir, VENICE_API_KEY: '', VENICE_AGENT_UPDATE_URL: 'http://127.0.0.1:9/', ...env },
  });
  const win = await app.firstWindow();
  await win.setViewportSize({ width: 1280, height: 800 }).catch(() => {});
  const errors = [];
  win.on('pageerror', (e) => errors.push(e.message));
  win.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  return { app, win, dataDir, errors };
}

(async () => {
  if (!process.env.E2E_PHASE) return runPhases();
  const { server, requests } = createMockServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/v1`;
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'venice-agent-work-'));
  fs.writeFileSync(path.join(workdir, 'README.md'), '# Proyek contoh\n');
  const shot = (win, name) => win.screenshot({ path: path.join(outDir, name) });
  const step = (s) => console.log(`• ${s}`);

  // 1) First start without an API key.
  if (phase(1)) {
    const { app, win, errors } = await launch({ baseUrl });
    await win.waitForSelector('.welcome');
    await win.waitForSelector('#banner:not([hidden])');
    step('tanpa API key: banner tampil');
    await shot(win, '1-tanpa-key.png');
    await win.click('#banner button');
    await win.waitForSelector('#settings-modal:not([hidden])');
    await shot(win, '2-pengaturan.png');
    await win.fill('#set-apikey', 'test-key');
    await win.click('#set-test');
    await win.waitForFunction(() => /Terhubung/.test(document.querySelector('#set-test-result').textContent), null, { timeout: 10000 });
    step(`uji koneksi: ${await win.textContent('#set-test-result')}`);
    await win.click('#settings-save', { noWaitAfter: true });
    await win.waitForSelector('#banner', { state: 'hidden' });
    step('key disimpan, banner hilang');
    await win.waitForSelector('#balance:not([hidden])');
    step(`saldo (key biasa, belum ada permintaan): ${await win.textContent('#balance-amount')}`);
    if (errors.length) throw new Error(`Error di jendela: ${errors.join(' | ')}`);
    await app.close();
  }

  // 2) Normal use with a key and a working folder.
  if (phase(2)) {
    const { app, win, errors } = await launch({ baseUrl, apiKeyPlain: 'test-key', defaultModel: 'mock-tools', lastWorkdir: workdir, browserHeadless: true });
    await win.waitForSelector('.welcome');
    await win.waitForFunction(() => document.querySelector('#model-btn').textContent.includes('Mock Tools'));
    await shot(win, '3-awal.png');

    await win.click('#model-btn');
    await win.waitForSelector('.m-row');
    step(`model tersedia: ${(await win.$$eval('.m-row .m-name', (n) => n.map((x) => x.textContent))).join(', ')}`);
    await shot(win, '4-pilih-model.png');
    await win.keyboard.press('Escape');

    await win.fill('#input', 'jalankan sesuatu');
    await win.press('#input', 'Enter');
    await win.waitForSelector('.tool.waiting .perm');
    step('agen meminta izin menjalankan perintah');
    await shot(win, '5-minta-izin.png');
    await win.click('.perm [data-act="allow"]');
    await win.waitForSelector('.tool.done');
    await win.waitForFunction(() => (document.querySelector('.msg.assistant:last-child .md') || {}).textContent?.includes('perintah berhasil'), null, { timeout: 10000 });
    await win.click('.tool-head');
    step('perintah dijalankan, jawaban akhir tampil');
    await win.waitForFunction(() => document.querySelector('#balance-amount').textContent === '$12.35', null, { timeout: 5000 });
    step(`saldo dari header jawaban: ${await win.textContent('#balance-amount')} (${await win.textContent('#balance-detail')})`);
    await shot(win, '6-selesai.png');

    const sessions = await win.$$eval('.s-item .t', (n) => n.map((x) => x.textContent));
    step(`riwayat sesi: ${sessions.join(', ')}`);

    // Browser tool running inside the Electron main process.
    await win.fill('#input', 'buka browser');
    await win.press('#input', 'Enter');
    await win.waitForFunction(() => document.querySelectorAll('.tool.done').length >= 2, null, { timeout: 60000 });
    await win.waitForFunction(() => document.querySelectorAll('.msg.assistant .md').length >= 2, null, { timeout: 10000 });
    const browserOut = await win.evaluate(() => {
      const s = document.querySelectorAll('.tool');
      return s[s.length - 1].className;
    });
    step(`alat browser dari dalam aplikasi: ${browserOut.includes('done') ? 'berhasil' : browserOut}`);
    await win.locator('.tool-head').last().click();
    await shot(win, '6b-browser.png');

    // A confirmation already on screen is settled when switching the session to Auto.
    win.on('dialog', (d) => d.accept());
    const doneCount = () => win.evaluate(() => document.querySelectorAll('.tool.done').length);
    let before = await doneCount();
    await win.fill('#input', 'jalankan sesuatu');
    await win.press('#input', 'Enter');
    await win.waitForSelector('.tool.waiting .perm');
    await win.selectOption('#perm-mode', 'auto');
    await win.waitForFunction((n) => !document.querySelector('.tool.waiting') && document.querySelectorAll('.tool.done').length > n, before, { timeout: 15000 });
    step('izin yang sedang menunggu langsung berjalan setelah beralih ke Auto');

    // A question with options: answered by clicking an option.
    await win.waitForFunction(() => !document.querySelector('#send-btn').classList.contains('stop'));
    await win.fill('#input', 'tanya saya dulu');
    await win.press('#input', 'Enter');
    await win.waitForSelector('.ask .ask-opt');
    await shot(win, '6c-pertanyaan.png');
    await win.click('.ask-opt[data-value="Python"]');
    await win.waitForFunction(() => /The user answered: Python/.test(document.querySelector('#messages').textContent), null, { timeout: 10000 });
    step('pertanyaan pilihan dijawab dengan klik opsi');

    // Bypass: the command runs without any confirmation...
    await win.waitForFunction(() => !document.querySelector('#send-btn').classList.contains('stop'));
    await win.selectOption('#perm-mode', 'bypass');
    await win.waitForFunction(() => document.querySelector('#perm-mode').classList.contains('bypass'));
    before = await doneCount();
    await win.fill('#input', 'jalankan sesuatu');
    await win.press('#input', 'Enter');
    await win.waitForFunction((n) => document.querySelectorAll('.tool.done').length > n, before, { timeout: 15000 });
    await win.waitForFunction(() => !document.querySelector('#send-btn').classList.contains('stop'));
    if (await win.$('.perm')) throw new Error('Bypass masih meminta izin');
    step('Bypass: perintah langsung jalan tanpa konfirmasi');

    // ...but a question still waits for the user.
    await win.fill('#input', 'tanya lagi');
    await win.press('#input', 'Enter');
    await win.waitForSelector('.ask .ask-opt');
    await win.click('.ask [data-act="answer-skip"]');
    await win.waitForFunction(() => /skipped this question/.test(document.querySelector('#messages').textContent), null, { timeout: 10000 });
    step('Bypass: pertanyaan pilihan tetap menunggu jawaban (dilewati manual)');
    await shot(win, '6d-bypass.png');

    // Text-mode model in a new session.
    await win.keyboard.press('Control+N');
    await win.waitForSelector('.welcome');
    await win.click('#model-btn');
    await win.click('.m-row[data-model="mock-text"]');
    await win.fill('#input', 'lihat folder');
    await win.press('#input', 'Enter');
    await win.waitForFunction(() => /Isi folder sudah saya lihat/.test(document.querySelector('#messages').textContent), null, { timeout: 10000 });
    step('model tanpa tool calling bawaan bekerja lewat mode teks');
    await shot(win, '7-mode-teks.png');

    if (errors.length) throw new Error(`Error di jendela: ${errors.join(' | ')}`);
    await app.close();
  }

  // 3) Admin key: full balance from GET /billing/balance.
  if (phase(3)) {
    const { app, win, errors } = await launch({ baseUrl, apiKeyPlain: 'admin-key', defaultModel: 'mock-tools', lastWorkdir: workdir });
    await win.waitForFunction(() => document.querySelector('#balance-amount').textContent === '$5.20', null, { timeout: 10000 });
    step(`saldo admin key: ${await win.textContent('#balance-amount')} (${await win.textContent('#balance-detail')})`);
    await shot(win, '8-saldo-admin.png');
    if (errors.length) throw new Error(`Error di jendela: ${errors.join(' | ')}`);
    await app.close();
  }

  // 4) No balance left: the model call answers 402.
  if (phase(4)) {
    const { app, win, errors } = await launch({ baseUrl, apiKeyPlain: 'broke-key', defaultModel: 'mock-tools', lastWorkdir: workdir });
    await win.waitForSelector('.welcome');
    await win.waitForFunction(() => document.querySelector('#model-btn').textContent.includes('Mock Tools'));
    await win.fill('#input', 'jalankan sesuatu');
    await win.press('#input', 'Enter');
    await win.waitForSelector('.notice.error', { timeout: 10000 });
    await win.waitForFunction(() => document.querySelector('#balance-amount').textContent === 'Saldo habis', null, { timeout: 5000 });
    step(`402: ${await win.textContent('#balance-amount')} (${await win.textContent('#balance-detail')})`);
    await shot(win, '9-saldo-habis.png');
    if (errors.length) throw new Error(`Error di jendela: ${errors.join(' | ')}`);
    await app.close();
  }

  // 5) English interface, then switching back to Indonesian from Settings.
  if (phase(5)) {
    const { app, win, errors } = await launch({ baseUrl, apiKeyPlain: 'test-key', defaultModel: 'mock-tools', lastWorkdir: workdir, browserHeadless: true, language: 'en' });
    await win.waitForSelector('.welcome');
    const h1 = await win.textContent('.welcome h1');
    if (h1 !== 'What do you want to get done?') throw new Error(`judul sambutan belum bahasa Inggris: ${h1}`);
    // Words that only appear in the Indonesian interface.
    const INDO = /\b(Sesi|Pengaturan|Kirim|Izinkan|Tolak|menunggu|Pilih|folder kerja|Riwayat|Saldo|berjalan|Lewati|Pertanyaan|Agen|baris|perintah|Sedang|dibatalkan)\b/;
    const leftovers = async (where) => {
      const text = await win.evaluate(() => {
        const vis = (el) => !el.closest('[hidden]');
        const attrs = [...document.querySelectorAll('[placeholder],[title]')].filter(vis).map((e) => `${e.getAttribute('placeholder') || ''} ${e.getAttribute('title') || ''}`);
        // What the (mock) model and the user wrote is not interface text.
        const hide = [...document.querySelectorAll('.msg.assistant .md, .msg.user, .ask-q, .ask-opts, .ask-done-q, .ask-done-a, .tool-summary, .s-item .t, #session-title')];
        hide.forEach((el) => (el.dataset.e2eHidden = el.style.display || '-', (el.style.display = 'none')));
        const body = document.body.innerText;
        hide.forEach((el) => (el.style.display = el.dataset.e2eHidden === '-' ? '' : el.dataset.e2eHidden));
        return `${body}\n${attrs.join('\n')}`;
      });
      const bad = text.split('\n').filter((l) => INDO.test(l));
      if (bad.length) throw new Error(`teks Indonesia tersisa (${where}): ${bad.slice(0, 5).join(' | ')}`);
    };
    await leftovers('sambutan');
    await shot(win, '10-en-awal.png');

    await win.fill('#input', 'jalankan sesuatu');
    await win.press('#input', 'Enter');
    await win.waitForSelector('.tool.waiting .perm');
    if ((await win.textContent('.perm [data-act="allow"]')) !== 'Allow') throw new Error('tombol izin belum bahasa Inggris');
    await leftovers('permintaan izin');
    await shot(win, '11-en-izin.png');
    await win.click('.perm [data-act="allow"]');
    await win.waitForFunction(() => !document.querySelector('#send-btn').classList.contains('stop'), null, { timeout: 15000 });
    await win.click('.tool-head');
    await leftovers('setelah perintah');

    await win.fill('#input', 'tanya saya dulu');
    await win.press('#input', 'Enter');
    await win.waitForSelector('.ask .ask-opt');
    if ((await win.textContent('.ask [data-act="answer-skip"]')) !== 'Skip') throw new Error('tombol Lewati belum bahasa Inggris');
    await leftovers('pertanyaan');
    await win.click('.ask-opt[data-value="Python"]');
    await win.waitForFunction(() => !document.querySelector('#send-btn').classList.contains('stop'), null, { timeout: 15000 });
    await shot(win, '12-en-selesai.png');
    step('tampilan bahasa Inggris: sambutan, izin, output alat, dan pertanyaan tanpa teks Indonesia');

    await win.click('#btn-settings');
    await win.waitForSelector('#settings-modal:not([hidden])');
    if ((await win.textContent('#settings-title')) !== 'Settings') throw new Error('judul pengaturan belum bahasa Inggris');
    await leftovers('pengaturan');
    await shot(win, '13-en-pengaturan.png');
    await win.selectOption('#set-language', 'id');
    await win.click('#settings-save', { noWaitAfter: true });
    await win.waitForFunction(() => document.querySelector('#btn-settings') && /Pengaturan/.test(document.querySelector('#btn-settings').textContent), null, { timeout: 10000 });
    step('ganti bahasa di Pengaturan: jendela dimuat ulang dalam bahasa Indonesia');
    if (errors.length) throw new Error(`Error di jendela: ${errors.join(' | ')}`);
    await app.close();
  }

  // 6) Attachments: file picker, a pasted screenshot, a file copied in Explorer, drag and drop.
  if (phase(6)) {
    const { app, win, errors } = await launch({ baseUrl, apiKeyPlain: 'test-key', defaultModel: 'mock-vision', lastWorkdir: workdir, browserHeadless: true });
    await win.waitForSelector('.welcome');
    await win.waitForFunction(() => document.querySelector('#model-btn').textContent.includes('Mock Vision'));
    const attDir = fs.mkdtempSync(path.join(os.tmpdir(), 'venice-agent-att-'));
    const notes = path.join(attDir, 'catatan.txt');
    fs.writeFileSync(notes, 'Daftar belanja: apel, roti, kopi\n');
    const photo = path.join(attDir, 'foto.png');
    fs.writeFileSync(photo, await win.screenshot());
    const report = path.join(attDir, 'laporan.pdf');
    fs.writeFileSync(report, '%PDF-1.4 contoh');
    const chips = () => win.$$eval('#attachments .att-chip:not(.loading) .att-name', (n) => n.map((x) => x.textContent));

    // Paperclip button (the file input behind it).
    await win.setInputFiles('#attach-input', [notes, photo]);
    await win.waitForFunction(() => document.querySelectorAll('#attachments .att-chip:not(.loading)').length === 2);
    if (!(await win.$('#attachments .att-chip img'))) throw new Error('gambar tidak punya pratinjau');
    step(`tombol lampiran: ${(await chips()).join(', ')}`);

    // Ctrl+V with a screenshot on the real clipboard, then with a file copied in Explorer.
    // The clipboard is restored afterwards (text or picture).
    const ps = (cmd) => require('child_process').execFileSync('powershell', ['-NoProfile', '-STA', '-Command', `Add-Type -AssemblyName System.Windows.Forms, System.Drawing; ${cmd}`], { encoding: 'utf8' });
    const q = (p) => `'${p.replace(/'/g, "''")}'`;
    const backup = path.join(attDir, 'clipboard-backup.png');
    const prevText = ps(`$i = [Windows.Forms.Clipboard]::GetImage(); if ($i) { $i.Save(${q(backup)}) }; [Console]::Out.Write([Windows.Forms.Clipboard]::GetText())`);
    try {
      ps(`[Windows.Forms.Clipboard]::SetImage([Drawing.Image]::FromFile(${q(photo)}))`);
      await win.click('#input');
      await win.keyboard.press('Control+V');
      await win.waitForFunction(() => document.querySelectorAll('#attachments .att-chip:not(.loading)').length === 3, null, { timeout: 5000 });
      step(`tempel screenshot: ${(await chips())[2]}`);
      ps(`Set-Clipboard -Path ${q(report)}`);
      await win.keyboard.press('Control+V');
      await win.waitForFunction(() => document.querySelectorAll('#attachments .att-chip:not(.loading)').length === 4, null, { timeout: 5000 });
      step(`tempel file dari Explorer: ${(await chips())[3]}`);
    } finally {
      if (fs.existsSync(backup)) ps(`[Windows.Forms.Clipboard]::SetImage([Drawing.Image]::FromFile(${q(backup)}))`);
      else if (prevText) ps(`[Windows.Forms.Clipboard]::SetText(${q(prevText)})`);
      else ps('[Windows.Forms.Clipboard]::Clear()');
    }

    // Dropping a file onto the window.
    await win.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(['x,y\n1,2\n'], 'data.csv', { type: 'text/csv' }));
      for (const type of ['dragenter', 'dragover', 'drop']) document.querySelector('#messages').dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
    });
    await win.waitForFunction(() => document.querySelectorAll('#attachments .att-chip:not(.loading)').length === 5, null, { timeout: 5000 });
    if (await win.isVisible('#drop-hint')) throw new Error('petunjuk seret masih tampil');
    step(`seret dan lepas: ${(await chips())[4]}`);
    await win.fill('#input', 'apa isi lampiran ini?');
    await shot(win, '14-lampiran.png');

    // Removing one, then sending the rest.
    await win.click('#attachments .att-chip:last-child .att-x');
    await win.waitForFunction(() => document.querySelectorAll('#attachments .att-chip').length === 4);
    await win.press('#input', 'Enter');
    await win.waitForFunction(() => /Saya melihat 2 gambar dan 1 file teks/.test(document.querySelector('#messages').textContent), null, { timeout: 10000 });
    if (!(await win.isHidden('#attachments'))) throw new Error('lampiran tidak dikosongkan setelah dikirim');
    const sent = requests[requests.length - 1].messages.filter((m) => m.role === 'user').pop();
    const sentText = sent.content.find((p) => p.type === 'text').text;
    if (!sentText.includes('Daftar belanja') || !sentText.includes('laporan.pdf') || sentText.includes('data.csv')) throw new Error(`isi pesan ke model salah: ${sentText.slice(0, 300)}`);
    const hist = await win.evaluate(() => ({ thumbs: document.querySelectorAll('.msg.user .att-thumb img').length, files: [...document.querySelectorAll('.msg.user .att-file .att-name')].map((n) => n.textContent) }));
    if (hist.thumbs !== 2 || hist.files.join() !== 'catatan.txt,laporan.pdf') throw new Error(`riwayat lampiran salah: ${JSON.stringify(hist)}`);
    step('dikirim: model menerima 2 gambar + isi file teks, riwayat menampilkan pratinjau');
    await shot(win, '15-lampiran-terkirim.png');

    // A model without vision gets a warning in the composer.
    await win.setInputFiles('#attach-input', [photo]);
    await win.click('#model-btn');
    await win.click('.m-row[data-model="mock-tools"]');
    await win.waitForSelector('#attachments .att-warn');
    step(`model tanpa vision: ${await win.textContent('#attachments .att-warn')}`);

    if (errors.length) throw new Error(`Error di jendela: ${errors.join(' | ')}`);
    await app.close();
  }

  // 7) Columns, projects, the files panel, @file and the update notice.
  if (phase(7)) {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'venice-agent-lain-'));
    fs.mkdirSync(path.join(workdir, 'src', 'dalam'), { recursive: true });
    fs.writeFileSync(path.join(workdir, 'src', 'app utama.js'), 'console.log(1);\n');
    fs.writeFileSync(path.join(workdir, 'src', 'dalam', 'gaya.css'), 'body{}\n');
    // A signed release, served like the real update server.
    const { signedManifest, rawPublic } = require('../scripts/publish-update');
    const { privateKey } = require('crypto').generateKeyPairSync('ed25519');
    const fake = path.join(other, 'VeniceAgent-Setup-9.9.9.exe');
    fs.writeFileSync(fake, 'bukan installer');
    let served = {};
    const upd = require('http').createServer((req, res) => {
      const body = served[req.url.split('?')[0]];
      res.writeHead(body ? 200 : 404);
      res.end(body);
    });
    await new Promise((r) => upd.listen(0, '127.0.0.1', r));
    const updUrl = `http://127.0.0.1:${upd.address().port}/`;
    const rel = signedManifest({ version: '9.9.9', notes: { id: '- Catatan rilis uji', en: '- Test release note' }, files: { setup: fake, portable: fake }, baseUrl: updUrl, privateKey });
    served = { '/version.json': rel.bytes, '/version.json.sig': rel.signature };

    const { app, win, errors, dataDir } = await launch(
      { baseUrl, apiKeyPlain: 'test-key', defaultModel: 'mock-tools', lastWorkdir: workdir, permissionMode: 'auto', projects: [{ path: other, at: 5 }, { path: workdir, at: 9 }] },
      { VENICE_AGENT_UPDATE_URL: updUrl, VENICE_AGENT_UPDATE_KEY: rawPublic(privateKey) },
    );
    await win.waitForSelector('.f-row');
    const saved = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
    const width = (sel) => win.evaluate((q) => { const e = document.querySelector(q); return e.offsetParent === null && getComputedStyle(e).display === 'none' ? 0 : Math.round(e.getBoundingClientRect().width); }, sel);
    const until = async (fn, what) => {
      for (let i = 0; i < 50; i++) {
        if (await fn()) return;
        await win.waitForTimeout(100);
      }
      throw new Error(`tidak tercapai: ${what}`);
    };
    const drag = async (sel, dx) => {
      const b = await win.locator(sel).boundingBox();
      await win.mouse.move(b.x, 400);
      await win.mouse.down();
      await win.mouse.move(b.x + dx / 2, 400, { steps: 4 });
      await win.mouse.move(b.x + dx, 400, { steps: 4 });
      await win.mouse.up();
    };

    // Columns: drag, reset, hide by dragging, keyboard.
    const [l0, r0] = [await width('#sidebar'), await width('#files')];
    await drag('#split-left', 80);
    await drag('#split-right', -110);
    const [l1, r1] = [await width('#sidebar'), await width('#files')];
    if (Math.abs(l1 - l0 - 80) > 3 || Math.abs(r1 - r0 - 110) > 3) throw new Error(`lebar kolom salah: ${l0}→${l1}, ${r0}→${r1}`);
    await until(() => saved().sidebarWidth === l1 && saved().filesWidth === r1, 'lebar tersimpan');
    step(`kolom digeser: kiri ${l0}→${l1}px, kanan ${r0}→${r1}px, tersimpan`);
    await win.dblclick('#split-left');
    if ((await width('#sidebar')) !== l0) throw new Error('klik dua kali tidak mengembalikan lebar');
    await drag('#split-left', -230);
    if (await width('#sidebar')) throw new Error('kolom kiri tidak tersembunyi saat digeser ke tepi');
    await shot(win, '16-kolom-kiri-sembunyi.png');
    await win.click('#toggle-sidebar');
    if (!(await width('#sidebar'))) throw new Error('kolom kiri tidak muncul lagi');
    await win.keyboard.press('Control+B');
    if (await width('#sidebar')) throw new Error('Ctrl+B tidak menyembunyikan kolom kiri');
    await win.keyboard.press('Control+B');
    await win.keyboard.press('Control+Shift+B');
    if (await width('#files')) throw new Error('Ctrl+Shift+B tidak menyembunyikan kolom kanan');
    await win.keyboard.press('Control+Shift+B');
    step('kolom kiri dan kanan bisa disembunyikan (geser ke tepi, tombol, pintasan)');

    // Files: open a folder, preview, back.
    await win.click('.f-row[data-rel="src"]');
    await win.waitForSelector('.f-row[data-rel="src/app utama.js"]');
    await win.click('.f-row[data-rel="src/app utama.js"]');
    await win.waitForFunction(() => /console\.log\(1\)/.test(document.querySelector('.f-text')?.textContent || ''));
    await win.click('[data-fact="back"]');
    step('kolom kanan: folder dibuka dan isi file ditampilkan');

    // @file in the message.
    await win.fill('#input', '');
    await win.type('#input', 'cek @gay');
    await win.waitForSelector('#mention:not([hidden]) .mn-row');
    await win.press('#input', 'Enter');
    if ((await win.inputValue('#input')) !== 'cek @src/dalam/gaya.css ') throw new Error(`sebutan file salah: ${await win.inputValue('#input')}`);
    await win.hover('.f-row[data-rel="src/app utama.js"]');
    await win.click('.f-row[data-rel="src/app utama.js"] .f-at');
    if ((await win.inputValue('#input')) !== 'cek @src/dalam/gaya.css @"src/app utama.js" ') throw new Error(`sebutan file salah: ${await win.inputValue('#input')}`);
    await shot(win, '17-proyek.png');
    step(`@file: ${await win.inputValue('#input')}`);

    // The agent writes a file: it appears in the panel on its own, and the prompt describes the project.
    await win.fill('#input', 'tulis file');
    await win.press('#input', 'Enter');
    await win.waitForSelector('.f-row[data-rel="catatan.txt"]', { timeout: 10000 });
    const sys = requests[requests.length - 1].messages[0].content;
    if (!sys.includes(workdir) || !/Top level right now: src\//.test(sys) || !sys.includes('VENICE.md')) throw new Error('prompt tidak menjelaskan folder proyek');
    step('file yang ditulis agen langsung muncul di kolom kanan');

    // Projects: switching starts a session there; the list is grouped by folder.
    await win.waitForFunction(() => !document.querySelector('#send-btn').classList.contains('stop'));
    const names = await win.$$eval('.p-group .p-name', (n) => n.map((x) => x.textContent.trim()));
    if (names.join() !== [path.basename(workdir), path.basename(other)].join()) throw new Error(`daftar proyek salah: ${names}`);
    if ((await win.$$('.p-group:first-child .s-item')).length !== 1) throw new Error('sesi tidak masuk ke proyeknya');
    await win.click('.p-group:nth-child(2) .p-name');
    await win.waitForFunction((n) => document.querySelector('#files-title').textContent === n && document.querySelector('.f-row[data-rel="VeniceAgent-Setup-9.9.9.exe"]'), path.basename(other));
    await until(() => saved().lastWorkdir === other, 'proyek terakhir tersimpan');
    step(`pindah proyek: ${names.join(' | ')}`);

    // Update notice.
    await win.waitForSelector('#update-pill:not([hidden])', { timeout: 15000 });
    await win.click('#update-pill');
    const up = await win.textContent('#update-body');
    if (!/→ 9\.9\.9/.test(up) || !/Catatan rilis uji/.test(up)) throw new Error(`info update salah: ${up}`);
    await shot(win, '18-update.png');
    step(`pemberitahuan update: ${await win.textContent('#update-pill')}`);
    await win.keyboard.press('Escape');
    if (errors.length) throw new Error(`Error di jendela: ${errors.join(' | ')}`);
    await app.close();
    upd.close();
  }

  server.close();
})().catch((e) => {
  console.error(`GAGAL: ${e.stack || e}`);
  process.exit(1);
});
