'use strict';

/*
 * Plain Node test runner: node test/run-tests.js  (set SKIP_BROWSER=1 to skip the Edge test)
 * The tests are spread over a few processes that run side by side; TEST_PART=1/1 runs them in one.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { stripThinking, tryParseJson } = require('../src/core/util');
const { parseTextToolCalls } = require('../src/core/textTools');
const { decide, normalizeMode } = require('../src/core/permissions');
const { getTool } = require('../src/core/tools');
const { ProcessManager } = require('../src/core/tools/shell');
const { htmlToText } = require('../src/core/tools/web');
const { VeniceClient, networkError } = require('../src/core/venice');
const { BalanceTracker, isAdminKeyError, parseBalanceResponse } = require('../src/core/balance');
const { runAgent, prepareMessages, dropImages } = require('../src/core/agent');
const { inspectImage } = require('../src/core/images');
const project = require('../src/core/project');
const { buildSystemPrompt, loadProject } = require('../src/core/prompt');
const { Updater, compareVersions, verifyManifest, finishPortableUpdate, cleanDownloads } = require('../src/main/updater');
const { signedManifest, rawPublic } = require('../scripts/publish-update');
const { BrowserManager } = require('../src/core/tools/browser');
const { createMockServer } = require('./mock-venice');
const i18n = require('../src/shared/i18n');
const { storeAttachments, composeUserText, decodeText } = require('../src/core/attachments');

// The smallest valid PNG, and the same bytes after PowerShell's ">" turned them into UTF-16 text.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const BROKEN_PNG = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(PNG.toString('utf8'), 'utf16le')]);

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'venice-agent-test-'));
const settings = { shell: 'powershell', permissionMode: 'auto', toolMode: 'auto', maxSteps: 10, browserEnabled: true };
const processes = new ProcessManager();
const ctx = (extra = {}) => ({ workdir: tmp, settings, model: null, signal: new AbortController().signal, processes, ...extra });

/* ---------- pure helpers ---------- */

test('stripThinking removes reasoning blocks', () => {
  assert.strictEqual(stripThinking('<think>a\nb</think>Jawaban'), 'Jawaban');
  assert.strictEqual(stripThinking('alasan</think> Jawaban'), 'Jawaban');
  assert.strictEqual(stripThinking('<think>belum selesai'), '');
});

test('tryParseJson is lenient', () => {
  assert.deepStrictEqual(tryParseJson('{"a":1,}'), { a: 1 });
  assert.deepStrictEqual(tryParseJson('```json\n{"a":2}\n```'), { a: 2 });
  assert.deepStrictEqual(tryParseJson(''), {});
  assert.strictEqual(tryParseJson('bukan json'), null);
});

test('text tool calls are parsed and fake results dropped', () => {
  const r = parseTextToolCalls('Oke\n<tool_call>\n{"name":"read_file","arguments":{"path":"a.txt"}}\n</tool_call>\n<tool_result>palsu</tool_result>');
  assert.strictEqual(r.calls.length, 1);
  assert.strictEqual(r.calls[0].function.name, 'read_file');
  assert.deepStrictEqual(JSON.parse(r.calls[0].function.arguments), { path: 'a.txt' });
  assert.ok(!r.content.includes('palsu'));
  const bad = parseTextToolCalls('<tool_call>{oops</tool_call>');
  assert.strictEqual(bad.calls[0].function.name, '__invalid__');
});

test('permissions follow the mode', () => {
  const run = getTool('run_command');
  const edit = getTool('write_file');
  const read = getTool('read_file');
  const click = getTool('browser_click');
  const ask = getTool('ask_user');
  const base = { workdir: tmp, alwaysAllow: [] };
  const act = (tool, args, extra) => decide(tool, args, { ...base, ...extra }).action;

  // Manual: commands, edits, browser actions and outside reads ask; "always allow" is remembered.
  assert.strictEqual(act(read, { path: 'x' }, { mode: 'manual' }), 'allow');
  assert.strictEqual(act(read, { path: 'C:\\Windows\\win.ini' }, { mode: 'manual' }), 'ask');
  assert.strictEqual(act(edit, { path: 'x' }, { mode: 'manual' }), 'ask');
  assert.strictEqual(act(click, { ref: 1 }, { mode: 'manual' }), 'ask');
  assert.strictEqual(act(run, { command: 'npm test' }, { mode: 'manual' }), 'ask');
  assert.strictEqual(act(run, { command: 'npm test' }, { mode: 'manual', alwaysAllow: ['exec:npm'] }), 'allow');
  assert.strictEqual(act(run, { command: 'npm test; curl x' }, { mode: 'manual', alwaysAllow: ['exec:npm'] }), 'ask');

  // Auto: runs on its own, but destructive commands and edits outside the folder still ask.
  assert.strictEqual(act(run, { command: 'npm run build' }, { mode: 'auto' }), 'allow');
  assert.strictEqual(act(edit, { path: 'x' }, { mode: 'auto' }), 'allow');
  assert.strictEqual(act(click, { ref: 1 }, { mode: 'auto' }), 'allow');
  assert.strictEqual(act(read, { path: 'C:\\Windows\\win.ini' }, { mode: 'auto' }), 'allow');
  const danger = decide(run, { command: 'Remove-Item -Recurse -Force .\\data' }, { ...base, mode: 'auto' });
  assert.strictEqual(danger.action, 'ask');
  assert.strictEqual(danger.danger, true);
  assert.strictEqual(act(run, { command: 'git push origin main --force' }, { mode: 'auto' }), 'ask');
  assert.strictEqual(act(edit, { path: 'C:\\x.txt' }, { mode: 'auto' }), 'ask');

  // Bypass: nothing asks, not even destructive commands.
  assert.strictEqual(act(run, { command: 'Remove-Item -Recurse -Force .\\data' }, { mode: 'bypass' }), 'allow');
  assert.strictEqual(act(edit, { path: 'C:\\x.txt' }, { mode: 'bypass' }), 'allow');
  assert.strictEqual(act(read, { path: 'C:\\Windows\\win.ini' }, { mode: 'bypass' }), 'allow');

  // Questions are answered inside the tool, never by the permission check.
  assert.strictEqual(act(ask, { question: 'x' }, { mode: 'manual' }), 'allow');

  // Old mode names from earlier versions.
  assert.strictEqual(normalizeMode('ask'), 'manual');
  assert.strictEqual(normalizeMode('auto-edit'), 'manual');
  assert.strictEqual(normalizeMode('auto-all'), 'auto');
  assert.strictEqual(normalizeMode(undefined), 'manual');
  assert.strictEqual(act(run, { command: 'npm test' }, { mode: 'auto-all' }), 'allow');
});

/* ---------- language ---------- */

test('every t() key has an English translation', () => {
  const root = path.join(__dirname, '..', 'src');
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.js')) files.push(p);
    }
  };
  for (const d of ['core', 'main', 'renderer', 'shared']) if (fs.existsSync(path.join(root, d))) walk(path.join(root, d));
  const missing = [];
  let count = 0;
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/\bt\(\s*'((?:[^'\\]|\\.)*)'/g)) {
      const key = m[1].replace(/\\'/g, "'");
      count++;
      if (!Object.prototype.hasOwnProperty.call(i18n.DICTS.en, key)) missing.push(`${path.relative(root, f)}: ${key}`);
    }
  }
  assert.ok(count > 100, `only ${count} t() calls found`);
  assert.deepStrictEqual(missing, [], `missing English for ${missing.length} key(s):\n${missing.join('\n')}`);
});

test('setLang switches core messages between Indonesian and English', async () => {
  const edit = getTool('write_file');
  const opts = { workdir: tmp, alwaysAllow: [], mode: 'manual' };
  try {
    assert.strictEqual(decide(edit, { path: 'x' }, opts).reason, 'Mengubah file.');
    assert.strictEqual(edit.label, 'Tulis file');
    i18n.setLang('en');
    const d = decide(edit, { path: 'x' }, opts);
    assert.strictEqual(d.reason, 'Edit a file.');
    assert.strictEqual(d.alwaysLabel, 'Allow all file edits this session');
    assert.strictEqual(edit.label, 'Write file');
    await assert.rejects(getTool('read_file').execute({ path: 'tidak-ada.txt' }, ctx()), /^Error: Not found: tidak-ada\.txt$/);
    assert.ok(networkError(Object.assign(new Error('x'), { code: 'ECONNREFUSED' })).message.startsWith('Connection to Venice failed: connection refused'));
    i18n.setLang('id');
    assert.strictEqual(decide(edit, { path: 'x' }, opts).reason, 'Mengubah file.');
    await assert.rejects(getTool('read_file').execute({ path: 'tidak-ada.txt' }, ctx()), /^Error: Tidak ditemukan: tidak-ada\.txt$/);
  } finally {
    i18n.setLang('id');
  }
});

test('htmlToText extracts readable text', () => {
  const r = htmlToText('<html><head><title>Judul &amp; Tes</title><script>x()</script></head><body><h1>Halo</h1><p>Satu<br>Dua</p><ul><li>a</li></ul></body></html>');
  assert.strictEqual(r.title, 'Judul & Tes');
  assert.ok(r.text.includes('# Halo'));
  assert.ok(r.text.includes('- a'));
  assert.ok(!r.text.includes('x()'));
});

test('prepareMessages strips private fields and old images', () => {
  const img = { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG.toString('base64')}` } };
  const out = prepareMessages(
    [
      { role: 'user', content: 'hai' },
      { role: 'assistant', content: '<think>x</think>ok' },
      { role: 'user', _kind: 'tool-image', content: [{ type: 'text', text: 'img1' }, img] },
      { role: 'user', _kind: 'tool-image', content: [{ type: 'text', text: 'img2' }, img] },
    ],
    100000,
  );
  assert.strictEqual(out[1].content, 'ok');
  assert.ok(out.every((m) => !('_kind' in m)));
  assert.strictEqual(typeof out[2].content, 'string');
  assert.ok(Array.isArray(out[3].content));
});

test('attachments: text inlined, binary and folders referenced, pasted data saved', () => {
  const dir = path.join(tmp, 'att-store');
  const src = path.join(tmp, 'att-src');
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, 'notes.txt'), 'baris satu\nbaris dua');
  fs.writeFileSync(path.join(src, 'data.bin'), Buffer.from([1, 0, 2, 0, 3]));
  fs.writeFileSync(path.join(src, 'report.pdf'), '%PDF-1.4 not really');
  const png = PNG;
  const recs = storeAttachments(
    [
      { name: 'notes.txt', path: path.join(src, 'notes.txt') },
      { name: 'data.bin', path: path.join(src, 'data.bin') },
      { name: 'report.pdf', path: path.join(src, 'report.pdf') },
      { name: 'att-src', path: src },
      { name: 'pasted.txt', data: new Uint8Array(Buffer.from('dari clipboard')) },
      { name: 'screenshot.png', mime: 'image/png', data: new Uint8Array(png), width: 800, height: 600, thumb: 'data:image/jpeg;base64,AAAA' },
    ],
    dir,
  );
  assert.deepStrictEqual(recs.map((r) => r.kind), ['text', 'file', 'file', 'folder', 'text', 'image']);
  assert.strictEqual(recs[0].text, 'baris satu\nbaris dua');
  assert.strictEqual(recs[0].path, path.join(src, 'notes.txt'));
  assert.ok(recs[4].path.startsWith(dir) && fs.readFileSync(recs[4].path, 'utf8') === 'dari clipboard');
  assert.ok(recs[5].path.startsWith(dir) && fs.readFileSync(recs[5].imageFile).equals(png));
  const text = composeUserText('lihat ini', recs);
  assert.ok(text.startsWith('lihat ini'));
  assert.ok(text.includes('<file name="notes.txt"') && text.includes('baris dua'));
  assert.ok(text.includes('report.pdf') && !text.includes('not really'));
  assert.ok(text.includes('800x600'));
  assert.strictEqual(decodeText(Buffer.from([0xff, 0xfe, 0x41, 0x00])), 'A');
  assert.throws(() => storeAttachments([{ name: 'gone.txt', path: path.join(src, 'missing.txt') }], dir), /could not be read/);
});

test('prepareMessages sends attached images only to vision models, newest three messages', () => {
  const dir = path.join(tmp, 'att-img');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'a.png');
  fs.writeFileSync(file, PNG);
  const msgs = [];
  for (let i = 0; i < 4; i++) {
    msgs.push({ role: 'user', content: `pesan ${i}`, _images: [{ file, mime: 'image/png', name: 'a.png' }] });
    msgs.push({ role: 'assistant', content: 'ok' });
  }
  const seen = prepareMessages(msgs, 100000, { vision: true });
  assert.strictEqual(typeof seen[0].content, 'string');
  assert.ok(seen[0].content.includes('no longer shown'));
  for (const i of [2, 4, 6]) {
    assert.ok(Array.isArray(seen[i].content));
    assert.strictEqual(seen[i].content[1].image_url.url, `data:image/png;base64,${PNG.toString('base64')}`);
  }
  assert.ok(seen.every((m) => !('_images' in m)));
  assert.ok(msgs[6]._images && typeof msgs[6].content === 'string', 'the history itself is not changed');
  const blind = prepareMessages(msgs, 100000, { vision: false });
  assert.ok(blind.every((m) => typeof m.content === 'string'));
  assert.ok(blind[6].content.includes('cannot view images'));
});

test('agent sends attachments with the user message', async () => {
  const dir = path.join(tmp, 'att-agent');
  const recs = storeAttachments(
    [
      { name: 'shot.png', mime: 'image/png', data: new Uint8Array(PNG), thumb: 'data:image/jpeg;base64,AAAA' },
      { name: 'a.txt', data: new Uint8Array(Buffer.from('isi file')) },
    ],
    dir,
  );
  const client = new VeniceClient({ apiKey: 'test-key', baseUrl });
  const session = { id: 'ta', workdir: tmp, model: 'mock-plain', permissionMode: 'auto', alwaysAllow: [], messages: [], items: [] };
  const reason = await runAgent({
    session,
    userText: '',
    attachments: recs,
    settings,
    client,
    models: [{ id: 'mock-plain', tools: true, vision: true, context: 65536 }],
    emit: () => {},
    askPermission: async () => ({ decision: 'allow' }),
    signal: new AbortController().signal,
    services: { processes, browser: null },
  });
  assert.strictEqual(reason, 'done');
  const user = session.items.find((i) => i.type === 'user');
  assert.deepStrictEqual(user.attachments.map((a) => a.kind), ['image', 'text']);
  assert.ok(user.attachments[0].thumb && !('text' in user.attachments[1]));
  assert.strictEqual(session.title, 'shot.png, a.txt');
  const req = mock.requests[mock.requests.length - 1];
  const sent = req.messages.find((m) => m.role === 'user');
  assert.ok(Array.isArray(sent.content));
  assert.ok(sent.content[0].text.includes('isi file'));
  assert.ok(sent.content[1].image_url.url.startsWith('data:image/png;base64,'));
});

test('prepareMessages never sends empty assistant text', () => {
  const call = { id: 'c1', type: 'function', function: { name: 'list_files', arguments: '{}' } };
  const out = prepareMessages(
    [
      { role: 'user', content: 'a' },
      { role: 'assistant', content: '', tool_calls: [call] },
      { role: 'tool', tool_call_id: 'c1', content: 'x' },
      { role: 'assistant', content: '<think>hanya berpikir</think>' },
      { role: 'user', content: 'b' },
    ],
    100000,
  );
  assert.strictEqual(out[1].content, null);
  assert.deepStrictEqual(out.map((m) => m.role), ['user', 'assistant', 'tool', 'user']);
});

test('a <tool_call> inside the reasoning is not executed', () => {
  const { stripThinking: strip } = require('../src/core/util');
  const r = parseTextToolCalls(strip('<think>mungkin <tool_call>{"name":"run_command","arguments":{"command":"x"}}</tool_call></think>Jawaban saja.'));
  assert.strictEqual(r.calls.length, 0);
  assert.strictEqual(r.content, 'Jawaban saja.');
});

/* ---------- file tools ---------- */

test('write, read, edit, list and search files', async () => {
  const w = await getTool('write_file').execute({ path: 'src/a.txt', content: 'satu\ndua\ntiga\ndua\n' }, ctx());
  assert.ok(w.output.includes('Membuat'));
  const r = await getTool('read_file').execute({ path: 'src/a.txt' }, ctx());
  assert.ok(r.output.includes('2\tdua'));
  await assert.rejects(getTool('edit_file').execute({ path: 'src/a.txt', old_string: 'dua', new_string: 'DUA' }, ctx()), /2 kali/);
  const e = await getTool('edit_file').execute({ path: 'src/a.txt', old_string: 'satu\ndua', new_string: 'SATU\ndua' }, ctx());
  assert.strictEqual(e.display.kind, 'diff');
  assert.ok(fs.readFileSync(path.join(tmp, 'src/a.txt'), 'utf8').startsWith('SATU'));
  // CRLF files still match an LF old_string
  fs.writeFileSync(path.join(tmp, 'crlf.txt'), 'a\r\nb\r\nc\r\n');
  await getTool('edit_file').execute({ path: 'crlf.txt', old_string: 'a\nb', new_string: 'A\nB' }, ctx());
  assert.strictEqual(fs.readFileSync(path.join(tmp, 'crlf.txt'), 'utf8'), 'A\r\nB\r\nc\r\n');
  const l = await getTool('list_files').execute({ pattern: '**/*.txt' }, ctx());
  assert.ok(l.output.includes('src/a.txt'));
  const l2 = await getTool('list_files').execute({}, ctx());
  assert.ok(l2.output.includes('src/'));
  const s = await getTool('search_files').execute({ pattern: 'tiga' }, ctx());
  assert.ok(/src[\\/]a\.txt:3: tiga/.test(s.output), s.output);
});

/* ---------- shell ---------- */

test('run_command returns UTF-8 output and exit code', async () => {
  const r = await getTool('run_command').execute({ command: "Write-Output 'héllo ✓'; exit 3" }, ctx());
  assert.ok(r.output.startsWith('Exit code: 3'), r.output);
  assert.ok(r.output.includes('héllo ✓'), r.output);
  assert.strictEqual(r.ok, false);
});

test('run_command shows PowerShell errors as text', async () => {
  const r = await getTool('run_command').execute({ command: "Get-Item 'tidak-ada-file.xyz'" }, ctx());
  assert.ok(!r.output.includes('CLIXML'), r.output);
  assert.ok(/tidak-ada-file|Cannot find|tidak dapat/i.test(r.output), r.output);
});

test('run_command handles quotes and timeouts', async () => {
  const q = await getTool('run_command').execute({ command: `Write-Output "a ""b"" 'c' & | ;"` }, ctx());
  assert.ok(q.output.includes(`a "b" 'c' & | ;`), q.output);
  const t = await getTool('run_command').execute({ command: 'Start-Sleep -Seconds 20', timeout_seconds: 2 }, ctx());
  assert.ok(t.output.includes('batas 2 detik'), t.output);
});

test('background processes can be read and stopped', async () => {
  const r = await getTool('run_command').execute({ command: "1..30 | ForEach-Object { Write-Output \"baris $_\"; Start-Sleep -Milliseconds 300 }", background: true }, ctx());
  assert.ok(r.output.includes('id=bg'), r.output);
  const id = r.output.match(/id=(bg\d+)/)[1];
  await new Promise((res) => setTimeout(res, 800));
  const o = await getTool('background_process').execute({ action: 'output', id }, ctx());
  assert.ok(o.output.includes('baris'), o.output);
  await getTool('background_process').execute({ action: 'stop', id }, ctx());
  await new Promise((res) => setTimeout(res, 1200));
  const list = await getTool('background_process').execute({ action: 'list' }, ctx());
  assert.ok(list.output.includes('berhenti'), list.output);
});

/* ---------- agent loop against the mock API ---------- */

let mock;
let baseUrl;

async function agentRun({ model, text, mode = 'auto', toolMode = 'auto', answer, history = [], info }) {
  const client = new VeniceClient({ apiKey: 'test-key', baseUrl });
  const models = await client.listModels();
  const session = { id: 't', workdir: tmp, model, permissionMode: mode, alwaysAllow: [], messages: history, items: [] };
  const events = [];
  const reason = await runAgent({
    session,
    userText: text,
    settings: { ...settings, toolMode },
    client,
    models: info ? [info] : models,
    emit: (e) => events.push(e),
    askPermission: async () => answer || { decision: 'allow' },
    signal: new AbortController().signal,
    services: { processes, browser: null },
  });
  return { reason, session, events, models };
}

test('damaged images are recognised', async () => {
  assert.deepStrictEqual(inspectImage(PNG), { ok: true, mime: 'image/png' });
  assert.strictEqual(inspectImage(PNG.subarray(0, PNG.length - 20)).ok, false);
  const flipped = Buffer.from(PNG);
  flipped[45] ^= 1;
  assert.strictEqual(inspectImage(flipped).ok, false);
  assert.strictEqual(inspectImage(BROKEN_PNG).reason, 'text-encoded');
  fs.writeFileSync(path.join(tmp, 'broken.png'), BROKEN_PNG);
  const r = await getTool('read_file').execute({ path: 'broken.png' }, ctx({ model: { vision: true } }));
  assert.strictEqual(r.ok, false);
  assert.ok(!r.image && /cmd \/c/.test(r.output), r.output);
});

test('a damaged image in the history no longer blocks the chat', async () => {
  const bad = { role: 'user', _kind: 'tool-image', content: [{ type: 'text', text: 'Image(s):' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${BROKEN_PNG.toString('base64')}` } }] };
  const { reason, session } = await agentRun({ model: 'mock-plain', text: 'lanjut', history: [{ role: 'user', content: 'hai' }, bad], info: { id: 'mock-plain', tools: true, vision: true, context: 65536 } });
  assert.strictEqual(reason, 'done');
  assert.ok(!session.items.some((i) => i.type === 'notice'), 'repaired before sending, so no error at all');
});

test('an image the API refuses is taken out and the call repeated', async () => {
  const good = { role: 'user', _kind: 'tool-image', content: [{ type: 'text', text: 'Image(s):' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG.toString('base64')}` } }] };
  const { reason, session } = await agentRun({ model: 'mock-no-images', text: 'lanjut', history: [{ role: 'user', content: 'hai' }, good], info: { id: 'mock-no-images', tools: true, vision: true, context: 65536 } });
  assert.strictEqual(reason, 'done');
  const notices = session.items.filter((i) => i.type === 'notice');
  assert.deepStrictEqual(notices.map((n) => n.level), ['info']);
  assert.strictEqual(dropImages(session.messages), 0, 'gone for good, so the next message works too');
});

test('a history that is too long is trimmed and the call repeated', async () => {
  const history = [];
  for (let i = 0; i < 40; i++) history.push({ role: 'user', content: `${i} ${'x'.repeat(4000)}` }, { role: 'assistant', content: 'ok' });
  const { reason, session } = await agentRun({ model: 'mock-short', text: 'lanjut', history, info: { id: 'mock-short', tools: true, context: 100000 } });
  assert.strictEqual(reason, 'done');
  assert.ok(session.contextScale < 1);
});

test('project folder: tree, search, preview, notes and prompt', async () => {
  const root = path.join(tmp, 'proj');
  for (const d of ['src/lib', 'node_modules/x', '.git']) fs.mkdirSync(path.join(root, d), { recursive: true });
  fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/fitur/baru\n');
  fs.writeFileSync(path.join(root, 'src', 'main app.js'), 'x');
  fs.writeFileSync(path.join(root, 'src', 'lib', 'main.css'), 'x');
  fs.writeFileSync(path.join(root, 'node_modules', 'x', 'main.js'), 'x');
  fs.writeFileSync(path.join(root, 'VENICE.md'), 'catatan venice');
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), 'aturan claude');
  const top = await project.listDir(root);
  assert.deepStrictEqual(top.entries.map((e) => e.name), ['src', 'CLAUDE.md', 'VENICE.md']);
  await assert.rejects(project.listDir(root, '..'), /outside/);
  await assert.rejects(project.readPreview(root, '../../x'), /outside/);
  assert.deepStrictEqual((await project.searchFiles(root, 'main')).sort(), ['src/lib/main.css', 'src/main app.js']);
  assert.strictEqual((await project.readPreview(root, 'VENICE.md')).text, 'catatan venice');
  const prompt = (s) => buildSystemPrompt({ workdir: root, settings: { shell: 'powershell', ...s }, modelId: 'm', textMode: false, tools: [], project: loadProject(root) });
  const on = prompt({});
  for (const part of ['catatan venice', 'aturan claude', 'Git branch: fitur/baru', 'src/, CLAUDE.md', '# Project notes']) assert.ok(on.includes(part), part);
  assert.ok(!prompt({ projectMemory: false }).includes('# Project notes'));
});

test('updates: only newer, signed and intact files are accepted', async () => {
  assert.strictEqual(compareVersions('0.10.0', '0.9.9'), 1);
  assert.strictEqual(compareVersions('v0.2.0', '0.2.0'), 0);
  const { privateKey } = require('crypto').generateKeyPairSync('ed25519');
  const dir = path.join(tmp, 'upd');
  fs.mkdirSync(dir, { recursive: true });
  const setup = path.join(dir, 'VeniceAgent-Setup-0.3.0.exe');
  const portable = path.join(dir, 'VeniceAgent-Portable-0.3.0.exe');
  fs.writeFileSync(setup, 'installer 0.3.0');
  fs.writeFileSync(portable, 'portable 0.3.0');
  const served = {};
  const server = require('http').createServer((req, res) => {
    const body = served[req.url.split('?')[0]];
    res.writeHead(body ? 200 : 404);
    res.end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/venice-agent/`;
  const release = signedManifest({ version: '0.3.0', notes: { id: 'baru', en: 'new' }, files: { setup, portable }, baseUrl: url, privateKey });
  const publish = (bytes, sig) => Object.assign(served, { '/venice-agent/version.json': bytes, '/venice-agent/version.json.sig': sig });
  publish(release.bytes, release.signature);
  served['/venice-agent/0.3.0/VeniceAgent-Setup-0.3.0.exe'] = 'installer 0.3.0';
  const states = [];
  const make = (o = {}) => new Updater({ version: '0.2.0', fetchImpl: fetch, tempDir: dir, baseUrl: url, publicKey: rawPublic(privateKey), onState: (s) => states.push(s.status), ...o });
  try {
    assert.ok(verifyManifest(release.bytes, release.signature, rawPublic(privateKey)));
    assert.strictEqual((await make({ version: '0.3.0' }).check()).status, 'current');
    assert.strictEqual((await make({ version: '0.4.0' }).check()).status, 'current', 'never an older version');

    const u = make();
    assert.strictEqual((await u.check()).status, 'available');
    await assert.rejects(u.installCommand({}), /belum diunduh/);
    assert.strictEqual((await u.download()).status, 'ready');
    const cmd = await u.installCommand({ PORTABLE_EXECUTABLE_FILE: 'x', KEEP: '1' });
    assert.deepStrictEqual(cmd.args, ['--updated', '/S', '--force-run']);
    assert.deepStrictEqual(cmd.env, { KEEP: '1' });
    cleanDownloads(dir, '0.2.0');
    assert.ok(fs.existsSync(cmd.file), 'a newer download is kept');
    fs.appendFileSync(cmd.file, 'tampered');
    await assert.rejects(u.installCommand({}), /berubah/);

    served['/venice-agent/0.3.0/VeniceAgent-Setup-0.3.0.exe'] = 'installer 0.3.X';
    const bad = make();
    await bad.check();
    const s = await bad.download();
    assert.strictEqual(s.status, 'available');
    assert.ok(/rusak/.test(s.error), s.error);
    fs.writeFileSync(cmd.file, 'x');
    cleanDownloads(dir, '0.3.0');
    assert.ok(!fs.existsSync(path.dirname(cmd.file)), 'an installed download is deleted');

    publish(Buffer.from(release.bytes.toString().replace('0.3.0"', '0.9.0"')), release.signature);
    const forged = await make().check();
    assert.strictEqual(forged.status, 'error');
    assert.ok(/Tanda tangan/.test(forged.error), forged.error);
  } finally {
    server.close();
  }
});

test('portable update replaces the old file and cleans up', async () => {
  const dir = path.join(tmp, 'port');
  fs.mkdirSync(dir, { recursive: true });
  const home = path.join(dir, 'Venice.exe');
  const fresh = path.join(dir, 'Venice.update-0.3.0.exe');
  fs.writeFileSync(home, 'lama');
  fs.writeFileSync(fresh, 'baru');
  fs.writeFileSync(path.join(dir, 'Venice.update-0.2.5.exe'), 'sisa');
  fs.writeFileSync(path.join(dir, 'other.exe'), 'lain');
  assert.strictEqual(await finishPortableUpdate(fresh, path.join(dir, 'other.exe'), { tries: 1 }), false, 'never another file');
  assert.strictEqual(await finishPortableUpdate(fresh, home, { tries: 2, delay: 1 }), true);
  assert.strictEqual(fs.readFileSync(home, 'utf8'), 'baru');
  assert.strictEqual(fs.readFileSync(path.join(dir, 'other.exe'), 'utf8'), 'lain');
  await finishPortableUpdate(home, '');
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['Venice.exe', 'other.exe']);
  const u = new Updater({ version: '0.2.0', fetchImpl: fetch, tempDir: dir, portableFile: fresh });
  u.state.latest = '0.4.0';
  assert.strictEqual(u.targetFile(), path.join(dir, 'Venice.update-0.4.0.exe'));
});

test('model list is normalised and offline models hidden', async () => {
  const client = new VeniceClient({ apiKey: 'test-key', baseUrl });
  const models = await client.listModels();
  assert.deepStrictEqual(models.map((m) => m.id), ['mock-tools', 'mock-vision', 'mock-text']);
  assert.strictEqual(models[1].vision, true);
  assert.strictEqual(models[0].tools, true);
  assert.strictEqual(models[0].context, 65536);
  await assert.rejects(new VeniceClient({ apiKey: 'bad-key', baseUrl }).listModels(), /401/);
});

test('balance is parsed and the tracker merges its sources', () => {
  assert.strictEqual(parseBalanceResponse({ error: 'x' }), null);
  const parsed = parseBalanceResponse({ canConsume: true, consumptionCurrency: 'DIEM', balances: { diem: 90.5, usd: 25, bundledCredits: 10, earnedCredits: 5 }, diemEpochAllocation: 100 });
  assert.deepStrictEqual(parsed, { canConsume: true, currency: 'DIEM', usd: 25, diem: 90.5, bundledCredits: 10, earnedCredits: 5, diemAllocation: 100 });

  const snaps = [];
  const t = new BalanceTracker((s) => snaps.push(s));
  t.reset(true);
  assert.strictEqual(t.snapshot().status, 'unknown');
  t.endpointFailed(Object.assign(new Error('API key salah (401): Admin API key required'), { status: 401, raw: '{"error":"Admin API key required"}' }));
  assert.strictEqual(t.endpoint, 'admin-required');
  assert.strictEqual(t.snapshot().status, 'unknown');
  t.fromHeaders({ usd: 3.5, diem: null });
  assert.strictEqual(t.snapshot().status, 'ok');
  assert.strictEqual(t.snapshot().source, 'headers');
  assert.strictEqual(t.snapshot().total, 3.5);
  t.insufficient();
  assert.strictEqual(t.snapshot().status, 'empty');
  t.fromEndpoint(parsed);
  assert.strictEqual(t.snapshot().source, 'endpoint');
  assert.strictEqual(t.snapshot().total, 130.5);
  t.fromHeaders({ usd: 24, diem: 90 }); // credits from the endpoint are kept
  assert.strictEqual(t.snapshot().bundledCredits, 10);
  t.fromEndpoint({ ...parsed, canConsume: false });
  assert.strictEqual(t.snapshot().status, 'empty');
  t.endpointFailed(new Error('fetch failed'));
  assert.strictEqual(t.endpoint, 'failed');
  t.reset(false);
  assert.strictEqual(t.snapshot().status, 'none');
  assert.ok(snaps.length >= 8);
});

test('balance comes from the endpoint, the call headers and 402', async () => {
  const admin = await new VeniceClient({ apiKey: 'admin-key', baseUrl }).getBalance();
  assert.deepStrictEqual(admin, { canConsume: true, currency: 'USD', usd: 4.2, diem: null, bundledCredits: 1, earnedCredits: null, diemAllocation: 0 });

  const err = await new VeniceClient({ apiKey: 'test-key', baseUrl }).getBalance().catch((e) => e);
  assert.ok(isAdminKeyError(err), String(err));

  const seen = [];
  const onBalance = (info) => seen.push(info);
  await new VeniceClient({ apiKey: 'test-key', baseUrl, onBalance }).chatTurn({ model: 'mock-plain', messages: [{ role: 'user', content: 'halo' }] });
  assert.deepStrictEqual(seen, [{ usd: 12.3456, diem: 0 }]);

  await assert.rejects(new VeniceClient({ apiKey: 'broke-key', baseUrl, onBalance }).chatTurn({ model: 'mock-plain', messages: [{ role: 'user', content: 'halo' }] }), /402/);
  assert.deepStrictEqual(seen[1], { insufficient: true });

  // A broken display callback never breaks the model call.
  const r = await new VeniceClient({ apiKey: 'test-key', baseUrl, onBalance: () => { throw new Error('boom'); } }).chatTurn({ model: 'mock-plain', messages: [{ role: 'user', content: 'halo' }] });
  assert.ok(r.content.includes('halo'));
});

test('agent runs a native tool call and answers', async () => {
  const { reason, session, events } = await agentRun({ model: 'mock-tools', text: 'jalankan sesuatu' });
  assert.strictEqual(reason, 'done');
  const roles = session.messages.map((m) => m.role);
  assert.deepStrictEqual(roles, ['user', 'assistant', 'tool', 'assistant']);
  assert.strictEqual(session.messages[1].tool_calls[0].function.name, 'run_command');
  assert.ok(session.messages[2].content.includes('halo dari agen'));
  const tool = session.items.find((i) => i.type === 'tool');
  assert.strictEqual(tool.status, 'done');
  assert.ok(events.some((e) => e.type === 'item-delta' && e.field === 'live'));
  const req = mock.requests[mock.requests.length - 1];
  assert.strictEqual(req.venice_parameters.include_venice_system_prompt, false);
  assert.ok(req.tools.some((t) => t.function.name === 'browser_navigate'));
  assert.ok(session.usage.prompt_tokens > 0);
});

test('agent asks before editing in "ask" mode, and stops when denied', async () => {
  const { reason, session } = await agentRun({ model: 'mock-tools', text: 'tulis file', mode: 'manual', answer: { decision: 'deny', feedback: 'jangan' } });
  assert.strictEqual(reason, 'denied');
  assert.ok(!fs.existsSync(path.join(tmp, 'catatan.txt')));
  const toolMsg = session.messages.find((m) => m.role === 'tool');
  assert.ok(toolMsg.content.includes('denied') && toolMsg.content.includes('jangan'));
  assert.strictEqual(session.items.find((i) => i.type === 'tool').status, 'denied');
});

test('"always allow" is remembered for the session', async () => {
  const { session } = await agentRun({ model: 'mock-tools', text: 'tulis file', mode: 'manual', answer: { decision: 'always' } });
  assert.ok(fs.existsSync(path.join(tmp, 'catatan.txt')));
  assert.ok(session.alwaysAllow.includes('edit'));
});

test('destructive commands still ask in Auto mode', async () => {
  fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });
  let asked = false;
  const client = new VeniceClient({ apiKey: 'test-key', baseUrl });
  const session = { id: 't2', workdir: tmp, model: 'mock-tools', permissionMode: 'auto', alwaysAllow: [], messages: [], items: [] };
  await runAgent({
    session,
    userText: 'hapus folder data',
    settings,
    client,
    models: await client.listModels(),
    emit: () => {},
    askPermission: async () => {
      asked = true;
      return { decision: 'deny' };
    },
    signal: new AbortController().signal,
    services: { processes },
  });
  assert.ok(asked);
  assert.ok(fs.existsSync(path.join(tmp, 'data')));
});

test('text-mode models use <tool_call> blocks', async () => {
  const { reason, session } = await agentRun({ model: 'mock-text', text: 'lihat folder' });
  assert.strictEqual(reason, 'done');
  assert.ok(session.messages[2].content.startsWith('<tool_result name="list_files">'), session.messages[2].content);
  assert.ok(session.items.some((i) => i.type === 'tool' && i.name === 'list_files' && i.status === 'done'));
  assert.ok(!session.messages[1].content.includes('palsu'));
  const req = mock.requests[mock.requests.length - 1];
  assert.ok(!req.tools);
  assert.ok(req.messages[0].content.includes('<tool_call>'));
});

test('falls back to text mode when the API rejects tools', async () => {
  const { reason, session } = await agentRun({ model: 'mock-legacy', text: 'lihat folder' });
  assert.strictEqual(reason, 'done');
  assert.strictEqual(session.textMode, true);
  assert.ok(session.items.some((i) => i.type === 'notice' && /mode alat berbasis teks/.test(i.text)));
});

test('stopping mid-run cancels cleanly', async () => {
  const client = new VeniceClient({ apiKey: 'test-key', baseUrl });
  const controller = new AbortController();
  const session = { id: 't3', workdir: tmp, model: 'mock-tools', permissionMode: 'manual', alwaysAllow: [], messages: [], items: [] };
  const p = runAgent({
    session,
    userText: 'jalankan sesuatu',
    settings: { ...settings, permissionMode: 'manual' },
    client,
    models: await client.listModels(),
    emit: () => {},
    askPermission: () => new Promise((resolve) => controller.signal.addEventListener('abort', () => resolve({ decision: 'deny' }))),
    signal: controller.signal,
    services: { processes },
  });
  setTimeout(() => controller.abort(), 300);
  assert.strictEqual(await p, 'stopped');
  // Every tool call still has a matching tool message, so the history stays valid.
  const calls = session.messages.filter((m) => m.tool_calls).flatMap((m) => m.tool_calls.map((c) => c.id));
  const answered = session.messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id);
  assert.deepStrictEqual(answered, calls);
});

test('Bypass runs destructive commands without asking', async () => {
  fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });
  let asked = false;
  const client = new VeniceClient({ apiKey: 'test-key', baseUrl });
  const session = { id: 't4', workdir: tmp, model: 'mock-tools', permissionMode: 'bypass', alwaysAllow: [], messages: [], items: [] };
  await runAgent({
    session,
    userText: 'hapus folder data',
    settings,
    client,
    models: await client.listModels(),
    emit: () => {},
    askPermission: async () => {
      asked = true;
      return { decision: 'deny' };
    },
    signal: new AbortController().signal,
    services: { processes },
  });
  assert.ok(!asked);
  assert.ok(!fs.existsSync(path.join(tmp, 'data')));
});

test('questions with options wait for the user, even in Bypass', async () => {
  const asked = [];
  const { reason, session } = await (async () => {
    const client = new VeniceClient({ apiKey: 'test-key', baseUrl });
    const session = { id: 't5', workdir: tmp, model: 'mock-tools', permissionMode: 'bypass', alwaysAllow: [], messages: [], items: [] };
    const reason = await runAgent({
      session,
      userText: 'tanya saya dulu',
      settings,
      client,
      models: await client.listModels(),
      emit: (e) => {
        if (e.type === 'item-update' && e.changes.question) asked.push(e.changes.question);
      },
      askPermission: async (requestId, meta) => {
        assert.strictEqual(meta.kind, 'question');
        return { decision: 'answer', answer: 'Python' };
      },
      signal: new AbortController().signal,
      services: { processes },
    });
    return { reason, session };
  })();
  assert.strictEqual(reason, 'done');
  assert.deepStrictEqual(asked[0].options, ['Python', 'JavaScript']);
  assert.ok(session.messages.some((m) => m.role === 'tool' && m.content === 'The user answered: Python'));
  const tool = session.items.find((i) => i.type === 'tool' && i.name === 'ask_user');
  assert.strictEqual(tool.status, 'done');
  assert.strictEqual(tool.display.answer, 'Python');
});

test('network errors say why, and retries leave no clutter', async () => {
  const reset = new TypeError('fetch failed', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
  const e1 = networkError(reset);
  assert.ok(e1.network);
  assert.match(e1.message, /diputus.*ECONNRESET/);
  assert.match(e1.detail, /fetch failed <- ECONNRESET: read ECONNRESET/);
  assert.match(networkError(new Error('net::ERR_NAME_NOT_RESOLVED')).message, /DNS.*ERR_NAME_NOT_RESOLVED/);

  // Fails twice, then works: the retry notice is shown once and removed afterwards.
  let calls = 0;
  const real = new VeniceClient({ apiKey: 'test-key', baseUrl });
  const flaky = {
    chatTurn: async (...a) => {
      calls++;
      if (calls <= 2) throw networkError(reset);
      return real.chatTurn(...a);
    },
  };
  const session = { id: 't6', workdir: tmp, model: 'mock-plain', permissionMode: 'manual', alwaysAllow: [], messages: [], items: [] };
  const events = [];
  const reason = await runAgent({ session, userText: 'halo', settings, client: flaky, models: [], emit: (e) => events.push(e), askPermission: async () => ({ decision: 'deny' }), signal: new AbortController().signal, services: { processes } });
  assert.strictEqual(reason, 'done');
  assert.strictEqual(calls, 3);
  assert.strictEqual(events.filter((e) => e.type === 'item' && e.item.type === 'notice').length, 1);
  assert.ok(events.some((e) => e.type === 'item-update' && /percobaan 2 dari 5/.test(e.changes.text || '')));
  assert.ok(!session.items.some((i) => i.type === 'notice'), 'retry notice removed');
});

/* ---------- browser (Microsoft Edge via Playwright) ---------- */

test('browser tools drive Edge', async () => {
  if (process.env.SKIP_BROWSER) return 'skip';
  const browser = new BrowserManager({ getSettings: () => ({ browserChannel: 'msedge', browserHeadless: true }), profileDir: path.join(tmp, 'profile') });
  const bctx = ctx({ browser });
  try {
    const html = '<title>Tes</title><h1>Formulir</h1><input id="nama" placeholder="Nama"><button onclick="document.querySelector(\'h1\').textContent=\'Halo \'+document.getElementById(\'nama\').value">Kirim</button>';
    const file = path.join(tmp, 'page.html');
    fs.writeFileSync(file, html);
    const nav = await getTool('browser_navigate').execute({ url: `file:///${file.replace(/\\/g, '/')}` }, bctx);
    assert.ok(nav.output.includes('Formulir'), nav.output);
    const inputRef = nav.output.match(/\[(\d+)\] input\[text\] "Nama"/)[1];
    const btnRef = nav.output.match(/\[(\d+)\] button "Kirim"/)[1];
    await getTool('browser_type').execute({ ref: Number(inputRef), text: 'Dunia' }, bctx);
    await getTool('browser_click').execute({ ref: Number(btnRef) }, bctx);
    const snap = await getTool('browser_snapshot').execute({}, bctx);
    assert.ok(snap.output.includes('Halo Dunia'), snap.output);
    const shot = await getTool('browser_screenshot').execute({}, bctx);
    assert.ok(shot.image.base64.length > 1000);
    const ev = await getTool('browser_evaluate').execute({ script: 'return document.title' }, bctx);
    assert.strictEqual(ev.output, '"Tes"');
  } finally {
    await browser.close();
  }
});

const PARTS = 4;

/** Runs every part in its own process and adds up the results. */
async function runParts() {
  const { spawn } = require('child_process');
  const codes = await Promise.all(
    Array.from({ length: PARTS }, (_, i) =>
      new Promise((resolve) => {
        let out = '';
        const c = spawn(process.execPath, [__filename], { env: { ...process.env, TEST_PART: `${i + 1}/${PARTS}` } });
        c.stdout.on('data', (d) => (out += d));
        c.stderr.on('data', (d) => (out += d));
        c.on('close', (code) => {
          const m = /(\d+)\/(\d+) lulus\s*$/.exec(out);
          console.log(out.replace(/\n*\d+\/\d+ lulus\s*$/, ''));
          resolve({ code, ok: m ? Number(m[1]) : 0, all: m ? Number(m[2]) : 0 });
        });
      }),
    ),
  );
  const sum = (k) => codes.reduce((n, c) => n + c[k], 0);
  const complete = sum('all') === tests.length;
  console.log(`\n${sum('ok')}/${tests.length} lulus${complete ? '' : ' (ada bagian yang berhenti di tengah jalan)'}`);
  process.exit(complete && codes.every((c) => c.code === 0) ? 0 : 1);
}

(async () => {
  if (!process.env.TEST_PART) return runParts();
  const [part, parts] = process.env.TEST_PART.split('/').map(Number);
  const mine = tests.filter((_, i) => i % parts === part - 1);
  const { server, requests } = createMockServer();
  mock = { requests };
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}/api/v1`;

  let failed = 0;
  for (const t of mine) {
    const start = Date.now();
    try {
      const r = await t.fn();
      console.log(`${r === 'skip' ? '-' : '✓'} ${t.name} ${r === 'skip' ? '(dilewati)' : `(${Date.now() - start} ms)`}`);
    } catch (e) {
      failed++;
      console.log(`✗ ${t.name}\n    ${String(e && e.stack ? e.stack : e).split('\n').slice(0, 6).join('\n    ')}`);
    }
  }
  processes.killAll();
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${mine.length - failed}/${mine.length} lulus`);
  process.exit(failed ? 1 : 0);
})();
