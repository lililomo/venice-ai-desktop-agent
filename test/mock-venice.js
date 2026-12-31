'use strict';

/**
 * A tiny stand-in for the Venice API (OpenAI-compatible), used by the tests and for
 * trying the app without an API key:  node test/mock-venice.js  → http://127.0.0.1:8789/api/v1
 *
 * Models:
 *   mock-tools  – native tool calling: runs one command, then answers.
 *   mock-text   – no native tools: uses <tool_call> text blocks.
 *   mock-legacy – not in /models and rejects `tools` with HTTP 400 (tests the fallback).
 *
 * API keys:
 *   bad-key    – 401 everywhere.
 *   admin-key  – may read GET /billing/balance (any other key gets 401 "Admin API key required").
 *   broke-key  – model calls answer 402 (no balance left).
 * Successful model calls carry x-venice-balance-usd / x-venice-balance-diem headers.
 */
const http = require('http');

const BALANCE_HEADERS = { 'x-venice-balance-usd': '12.3456', 'x-venice-balance-diem': '0' };

function sse(res, chunks, delay = 5) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', ...BALANCE_HEADERS });
  let i = 0;
  const next = () => {
    if (i < chunks.length) {
      res.write(`data: ${JSON.stringify(chunks[i++])}\n\n`);
      setTimeout(next, delay);
    } else {
      res.write('data: [DONE]\n\n');
      res.end();
    }
  };
  next();
}

function contentChunks(text, extra = {}) {
  const parts = text.match(/.{1,12}/gs) || [''];
  const chunks = parts.map((p) => ({ choices: [{ index: 0, delta: { content: p } }] }));
  chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], ...extra });
  chunks.push({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 } });
  return chunks;
}

function toolCallChunks(name, args, id = 'call_mock_1') {
  const json = JSON.stringify(args);
  const half = Math.floor(json.length / 2);
  return [
    { choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: '' } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: json.slice(0, half) } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: json.slice(half) } }] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    { choices: [], usage: { prompt_tokens: 200, completion_tokens: 20, total_tokens: 220 } },
  ];
}

function lastRealUser(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'user' && typeof m.content === 'string' && !m.content.startsWith('<tool_result')) return m.content;
  }
  return '';
}

function createMockServer() {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const auth = req.headers.authorization || '';
      if (!auth.startsWith('Bearer ') || auth === 'Bearer bad-key') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Authentication failed' }));
        return;
      }
      if (req.method === 'GET' && req.url === '/api/v1/billing/balance') {
        if (auth !== 'Bearer admin-key') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Admin API key required' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ canConsume: true, consumptionCurrency: 'USD', balances: { diem: null, usd: 4.2, bundledCredits: 1, earnedCredits: null }, diemEpochAllocation: 0 }));
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/api/v1/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            object: 'list',
            type: 'text',
            data: [
              { id: 'mock-tools', type: 'text', object: 'model', model_spec: { name: 'Mock Tools', availableContextTokens: 65536, traits: ['default'], capabilities: { supportsFunctionCalling: true, supportsVision: false, supportsReasoning: false } } },
              { id: 'mock-text', type: 'text', object: 'model', model_spec: { name: 'Mock Text Only', availableContextTokens: 32768, capabilities: { supportsFunctionCalling: false } } },
              { id: 'mock-vision', type: 'text', object: 'model', model_spec: { name: 'Mock Vision', availableContextTokens: 65536, capabilities: { supportsFunctionCalling: true, supportsVision: true } } },
              { id: 'mock-offline', type: 'text', object: 'model', model_spec: { name: 'Offline', offline: true, capabilities: {} } },
            ],
          }),
        );
        return;
      }
      if (req.method === 'POST' && req.url === '/api/v1/chat/completions') {
        let json;
        try {
          json = JSON.parse(body);
        } catch {
          res.writeHead(400);
          res.end('{"error":"bad json"}');
          return;
        }
        requests.push(json);
        if (auth === 'Bearer broke-key') {
          res.writeHead(402, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Insufficient USD or Diem balance to complete request. Visit https://venice.ai/settings/api to add credits.' }));
          return;
        }
        const msgs = json.messages || [];
        const last = msgs[msgs.length - 1] || {};
        const userText = lastRealUser(msgs);

        // Like Venice: one image that cannot be decoded refuses the whole request.
        const images = msgs.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((p) => p.type === 'image_url');
        const damaged = images.some((p) => /^\/\//.test(p.image_url.url.split('base64,')[1] || ''));
        if (damaged || (images.length && json.model === 'mock-no-images')) {
          const message = 'Supplied image did not pass validation checks. The image data could not be decoded.';
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: message, details: { _errors: [], messages: { 1: { _errors: [], content: { 1: { image_url: { url: { _errors: [message] } } } } } } } }));
          return;
        }
        if (json.model === 'mock-short' && JSON.stringify(msgs.slice(1)).length > 60000) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: "This model's maximum context length is 16000 tokens. Please reduce the length of the messages." }));
          return;
        }

        if (json.model === 'mock-legacy' && json.tools) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'This model does not support tools / function calling' }));
          return;
        }

        if (json.model === 'mock-tools') {
          if (last.role === 'user') {
            if (/tulis file/i.test(userText)) return sse(res, toolCallChunks('write_file', { path: 'catatan.txt', content: 'halo\n' }));
            if (/hapus/i.test(userText)) return sse(res, toolCallChunks('run_command', { command: 'Remove-Item -Recurse -Force .\\data' }));
            if (/tanya/i.test(userText)) return sse(res, toolCallChunks('ask_user', { question: 'Pakai bahasa apa?', options: ['Python', 'JavaScript'] }));
            if (/buka browser/i.test(userText)) return sse(res, toolCallChunks('browser_navigate', { url: 'data:text/html,<title>Uji</title><h1>Halo Browser</h1><button>Tombol</button>' }));
            return sse(res, toolCallChunks('run_command', { command: "Write-Output 'halo dari agen'" }));
          }
          if (last.role === 'tool') {
            if (/The user answered|skipped this question/.test(last.content)) return sse(res, contentChunks(`Oke. ${last.content}`));
            const ok = /halo dari agen|Membuat|Menimpa|Halo Browser/.test(last.content);
            const denied = /denied/i.test(last.content);
            return sse(res, contentChunks(denied ? 'Baik, saya tidak menjalankannya.' : ok ? '<think>cek hasil</think>Selesai: **perintah berhasil**.' : `Hasil tak terduga: ${last.content.slice(0, 80)}`));
          }
        }

        if (json.model === 'mock-text' || json.model === 'mock-legacy') {
          if (last.role === 'user' && typeof last.content === 'string' && last.content.startsWith('<tool_result')) {
            return sse(res, contentChunks(`Isi folder sudah saya lihat. (${last.content.includes('list_files') ? 'ok' : 'aneh'})`));
          }
          return sse(res, contentChunks('Saya cek dulu.\n<tool_call>\n{"name": "list_files", "arguments": {"path": "."}}\n</tool_call>\n<tool_result>palsu</tool_result>'));
        }

        if (last.role === 'user' && Array.isArray(last.content)) {
          const images = last.content.filter((p) => p.type === 'image_url').length;
          const text = last.content.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
          const files = (text.match(/<file name="/g) || []).length;
          return sse(res, contentChunks(`Saya melihat ${images} gambar dan ${files} file teks.`));
        }

        return sse(res, contentChunks(`Halo! Anda menulis: ${userText}`));
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{"error":"not found"}');
    });
  });
  return { server, requests };
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 8789;
  const { server } = createMockServer();
  server.listen(port, '127.0.0.1', () => console.log(`Mock Venice API di http://127.0.0.1:${port}/api/v1 (API key apa saja)`));
}

module.exports = { createMockServer };
