'use strict';

const { parseBalanceResponse, parseBalanceHeaders } = require('./balance');
const { t } = require('../shared/i18n');

const DEFAULT_BASE_URL = 'https://api.venice.ai/api/v1';

class VeniceError extends Error {
  constructor(message, status, raw) {
    super(message);
    this.name = 'VeniceError';
    this.status = status;
    this.raw = raw || '';
  }
}

/** Readable text for an HTTP status, in the current language (built at call time). */
function statusHint(status) {
  const hints = {
    400: t('Permintaan ditolak (400)'),
    401: t('API key salah, atau model ini khusus pengguna Pro (401)'),
    402: t('Saldo/kredit API Venice tidak cukup (402)'),
    403: t('Akses ditolak, cek pembatasan IP API key (403)'),
    404: t('Alamat API atau model tidak ditemukan (404)'),
    415: t('Format permintaan tidak didukung (415)'),
    429: t('Terlalu banyak permintaan / rate limit (429)'),
    500: t('Server Venice gagal memproses (500)'),
    502: t('Gateway Venice bermasalah (502)'),
    503: t('Model sedang penuh, coba lagi atau ganti model (503)'),
    504: t('Waktu habis di server Venice (504)'),
  };
  return Object.prototype.hasOwnProperty.call(hints, status) ? hints[status] : '';
}

/** The readable messages inside Venice's nested validation details ({ field: { _errors: [...] } }). */
function detailMessages(details, out = []) {
  if (typeof details === 'string') out.push(details);
  else if (details && typeof details === 'object') for (const v of Object.values(details)) detailMessages(v, out);
  return [...new Set(out.filter((m) => m && m.trim()))];
}

function errorFromResponse(status, bodyText) {
  let detail = '';
  try {
    const j = JSON.parse(bodyText);
    if (typeof j.error === 'string') detail = j.error;
    else if (j.error && typeof j.error.message === 'string') detail = j.error.message;
    else if (typeof j.message === 'string') detail = j.message;
    // Validation details repeat the message as nested JSON: show them only when they add something.
    if (j.details) {
      const extra = detailMessages(j.details).filter((m) => !detail.includes(m));
      if (extra.length) detail += ` ${extra.join(' ').slice(0, 600)}`;
    }
  } catch {
    detail = (bodyText || '').slice(0, 600);
  }
  const hint = statusHint(status) || `HTTP ${status}`;
  return new VeniceError(detail ? `${hint}: ${detail}` : hint, status, bodyText);
}

/** [pattern, readable cause] pairs for low-level network errors (text built at call time). */
const netHints = () => [
  [/ECONNRESET|ERR_CONNECTION_RESET|other side closed|UND_ERR_SOCKET|socket hang up|ERR_CONNECTION_CLOSED|ERR_EMPTY_RESPONSE/i, t('koneksi diputus di tengah jalan')],
  [/ETIMEDOUT|CONNECT_TIMEOUT|ERR_TIMED_OUT|ERR_CONNECTION_TIMED_OUT|HEADERS_TIMEOUT|BODY_TIMEOUT/i, t('waktu tunggu koneksi habis')],
  [/ENOTFOUND|EAI_AGAIN|ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED/i, t('alamat server tidak ditemukan (DNS)')],
  [/ECONNREFUSED|ERR_CONNECTION_REFUSED/i, t('koneksi ditolak')],
  [/ENETUNREACH|EHOSTUNREACH|ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED|ERR_ADDRESS_UNREACHABLE/i, t('jaringan tidak terjangkau')],
  [/CERT|SSL|TLS|ERR_SSL/i, t('masalah sertifikat/TLS')],
  [/ERR_PROXY|ERR_TUNNEL/i, t('masalah proxy')],
];

/** The chain of causes behind a failed fetch, e.g. "fetch failed <- ECONNRESET: read ECONNRESET". */
function describeCause(err) {
  const parts = [];
  let c = err;
  for (let i = 0; c && i < 5; i++, c = c.cause) {
    const bit = [c.code, c.message].filter(Boolean).join(': ');
    if (bit && !parts.includes(bit)) parts.push(bit);
    if (Array.isArray(c.errors)) for (const e of c.errors) parts.push([e.code, e.address].filter(Boolean).join(' '));
  }
  return parts.join(' <- ');
}

/** Turns a low-level fetch failure into a VeniceError that says what went wrong. */
function networkError(err) {
  const detail = describeCause(err);
  const hint = (netHints().find(([re]) => re.test(detail)) || [null, t('koneksi gagal')])[1];
  const code = (detail.match(/\b(ERR_[A-Z_]+|UND_ERR_[A-Z_]+|E[A-Z]{3,})\b/) || [])[1] || '';
  const e = new VeniceError(`${t('Koneksi ke Venice gagal: {hint}', { hint })}${code ? ` (${code})` : ''}`, 0, detail);
  e.network = true;
  e.detail = detail;
  return e;
}

function isAbortLike(err, signal) {
  return !!(signal && signal.aborted) || (err && (err.name === 'AbortError' || err.name === 'TimeoutError'));
}

function normalizeModel(m) {
  const spec = m.model_spec || {};
  const caps = spec.capabilities || {};
  const traits = Array.isArray(spec.traits) ? spec.traits : spec.traits ? [spec.traits] : [];
  return {
    id: m.id,
    name: spec.name || m.id,
    context: spec.availableContextTokens || m.context_length || null,
    maxCompletion: spec.maxCompletionTokens || null,
    tools: !!caps.supportsFunctionCalling,
    vision: !!caps.supportsVision,
    reasoning: !!caps.supportsReasoning,
    code: !!caps.optimizedForCode,
    webSearch: !!caps.supportsWebSearch,
    traits,
    offline: !!spec.offline,
    beta: !!(spec.beta || spec.betaModel),
    deprecated: spec.deprecation ? spec.deprecation.date || spec.deprecation.removesAt || true : null,
    privacy: spec.privacy || null,
    pricing: spec.pricing || null,
  };
}

class VeniceClient {
  /**
   * onBalance(info) is called after each model call: with { usd, diem } from the
   * balance headers, or with { insufficient: true } on HTTP 402.
   */
  constructor({ apiKey, baseUrl, onBalance, fetchImpl, onNetworkError }) {
    this.apiKey = apiKey || '';
    this.baseUrl = (baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.onBalance = onBalance || null;
    // The desktop app passes Chromium's network stack (Electron net.fetch); tests use Node's fetch.
    this.fetchImpl = fetchImpl || ((url, init) => fetch(url, init));
    this.onNetworkError = onNetworkError || null;
  }

  noteNetworkError(err, url, phase) {
    if (!this.onNetworkError) return;
    try {
      this.onNetworkError(err, { path: String(url).replace(this.baseUrl, ''), phase });
    } catch {
      /* logging must never break a call */
    }
  }

  /** fetch(), with network failures turned into a readable VeniceError. */
  async request(url, init) {
    try {
      return await this.fetchImpl(url, init);
    } catch (e) {
      if (isAbortLike(e, init && init.signal)) throw e;
      const err = networkError(e);
      this.noteNetworkError(err, url, 'connect');
      throw err;
    }
  }

  reportBalance(info) {
    if (!info || !this.onBalance) return;
    try {
      this.onBalance(info);
    } catch {
      /* a display problem must never break a model call */
    }
  }

  /** GET /billing/balance. Venice only allows it for admin keys (401 otherwise). */
  async getBalance(signal) {
    const res = await this.request(`${this.baseUrl}/billing/balance`, { headers: this.headers(), signal });
    const text = await res.text();
    if (!res.ok) throw errorFromResponse(res.status, text);
    let parsed = null;
    try {
      parsed = parseBalanceResponse(JSON.parse(text));
    } catch {
      /* handled below */
    }
    if (!parsed) throw new VeniceError(t('Respons saldo tidak dapat dibaca.'), res.status, text);
    return parsed;
  }

  headers(extra = {}) {
    const h = { 'Content-Type': 'application/json', 'User-Agent': 'VeniceAgent', ...extra };
    if (this.apiKey) h.Authorization = `Bearer ${this.apiKey.replace(/^Bearer\s+/i, '')}`;
    return h;
  }

  async listModels(signal) {
    const res = await this.request(`${this.baseUrl}/models?type=text`, { headers: this.headers(), signal });
    const text = await res.text();
    if (!res.ok) throw errorFromResponse(res.status, text);
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new VeniceError(t('Respons daftar model bukan JSON yang valid.'), res.status, text);
    }
    const list = (json.data || [])
      .filter((m) => !m.type || m.type === 'text')
      .map(normalizeModel)
      .filter((m) => !m.offline);
    list.sort((a, b) => Number(b.tools) - Number(a.tools) || a.name.localeCompare(b.name));
    return list;
  }

  /** Yields parsed SSE chunks from POST /chat/completions with stream=true. */
  async *stream(body, signal) {
    const res = await this.request(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: this.headers({ Accept: 'text/event-stream' }),
      body: JSON.stringify({ ...body, stream: true }),
      signal,
    });
    if (!res.ok) {
      if (res.status === 402) this.reportBalance({ insufficient: true });
      throw errorFromResponse(res.status, await res.text());
    }
    this.reportBalance(parseBalanceHeaders(res.headers));

    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('event-stream')) {
      // Server ignored stream=true: treat the whole body as one completion.
      const text = await res.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        throw new VeniceError(t('Respons tidak dapat dibaca.'), res.status, text);
      }
      yield { __full: json };
      return;
    }

    const decoder = new TextDecoder();
    let buf = '';
    const reader = res.body[Symbol.asyncIterator]();
    try {
      for (;;) {
        let step;
        try {
          step = await reader.next();
        } catch (e) {
          // The connection dropped in the middle of the answer.
          if (isAbortLike(e, signal)) throw e;
          const err = networkError(e);
          this.noteNetworkError(err, '/chat/completions', 'stream');
          throw err;
        }
        if (step.done) return;
        const chunk = step.value;
        buf += decoder.decode(chunk, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).replace(/\r$/, '');
          buf = buf.slice(nl + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data) continue;
          if (data === '[DONE]') return;
          let parsed;
          try {
            parsed = JSON.parse(data);
          } catch {
            continue;
          }
          if (parsed.error) {
            const msg = typeof parsed.error === 'string' ? parsed.error : parsed.error.message || JSON.stringify(parsed.error);
            throw new VeniceError(t('Error dari Venice saat streaming: {error}', { error: msg }), 0, data);
          }
          yield parsed;
        }
      }
    } finally {
      if (reader.return) await Promise.resolve(reader.return()).catch(() => {});
    }
  }

  /**
   * One model call. Streams text through onDelta(kind, text) where kind is
   * "content" or "reasoning", and returns the assembled message.
   */
  async chatTurn(body, { signal, onDelta } = {}) {
    const out = { content: '', reasoning: '', toolCalls: [], usage: null, finishReason: null };
    const emit = (kind, text) => {
      if (!text) return;
      if (kind === 'content') out.content += text;
      else out.reasoning += text;
      onDelta?.(kind, text);
    };

    for await (const chunk of this.stream(body, signal)) {
      if (chunk.__full) {
        const choice = chunk.__full.choices?.[0] || {};
        const msg = choice.message || {};
        emit('reasoning', msg.reasoning_content || '');
        emit('content', msg.content || '');
        for (const tc of msg.tool_calls || []) out.toolCalls.push(normalizeToolCall(tc));
        out.usage = chunk.__full.usage || null;
        out.finishReason = choice.finish_reason || null;
        break;
      }
      if (chunk.usage) out.usage = chunk.usage;
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      const d = choice.delta || choice.message || {};
      if (typeof d.reasoning_content === 'string') emit('reasoning', d.reasoning_content);
      else if (typeof d.reasoning === 'string') emit('reasoning', d.reasoning);
      if (typeof d.content === 'string') emit('content', d.content);
      if (Array.isArray(d.tool_calls)) mergeToolCallDeltas(out.toolCalls, d.tool_calls);
      if (choice.finish_reason) out.finishReason = choice.finish_reason;
    }

    out.toolCalls = out.toolCalls
      .filter((tc) => tc && tc.function && tc.function.name)
      .map((tc, i) => ({ ...tc, id: tc.id || `call_${Date.now().toString(36)}_${i}` }));
    return out;
  }
}

function normalizeToolCall(tc) {
  const args = tc.function?.arguments;
  return {
    id: tc.id || '',
    type: 'function',
    function: {
      name: tc.function?.name || '',
      arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}),
    },
  };
}

function mergeToolCallDeltas(slots, deltas) {
  for (const tc of deltas) {
    let i = typeof tc.index === 'number' ? tc.index : -1;
    if (i < 0) {
      const last = slots.length - 1;
      i = last >= 0 && (!tc.id || slots[last].id === tc.id) ? last : slots.length;
    }
    const slot = (slots[i] ||= { id: '', type: 'function', function: { name: '', arguments: '' } });
    if (tc.id) slot.id = tc.id;
    const name = tc.function?.name;
    if (name && slot.function.name !== name) slot.function.name += name;
    const args = tc.function?.arguments;
    if (typeof args === 'string') slot.function.arguments += args;
    else if (args && typeof args === 'object') slot.function.arguments = JSON.stringify(args);
  }
}

module.exports = { VeniceClient, VeniceError, DEFAULT_BASE_URL, normalizeModel, networkError, describeCause };
