'use strict';

const { getTools, getTool, toOpenAiSchema, safeSummary } = require('./tools');
const { buildSystemPrompt, loadProject } = require('./prompt');
const { parseTextToolCalls, formatTextToolResults } = require('./textTools');
const { decide, grantAlways, normalizeMode } = require('./permissions');
const { newId, stripThinking, tryParseJson, truncateMiddle, sleep, isAbort, abortError } = require('./util');
const { t } = require('../shared/i18n');
const { dataUrlOk } = require('./images');
const { composeUserText, attachmentsForUi, imageRefs, expandImages, IMAGE_SIZE_ESTIMATE } = require('./attachments');

const MODEL_TOOL_OUTPUT_LIMIT = 30000;
const UI_OUTPUT_LIMIT = 20000;

function makeTitle(text) {
  const s = String(text).replace(/\s+/g, ' ').trim();
  return s.length > 60 ? `${s.slice(0, 57)}…` : s || t('Sesi baru');
}

function useTextMode(settings, model, session) {
  if (settings.toolMode === 'text') return true;
  if (settings.toolMode === 'native') return false;
  if (session.textMode) return true;
  return !!model && model.tools === false;
}

function veniceParams(settings) {
  const p = { include_venice_system_prompt: !!settings.includeVeniceSystemPrompt };
  if (settings.webSearch && settings.webSearch !== 'off') p.enable_web_search = settings.webSearch;
  return p;
}

function isToolResultMsg(m) {
  return m._kind === 'tool-result' || m._kind === 'tool-image';
}

function msgSize(m) {
  let c = 0;
  if (typeof m.content === 'string') c = m.content.length;
  else if (Array.isArray(m.content)) {
    // An image costs about the same whatever its base64 length, so it counts as a fixed size.
    for (const p of m.content) c += p.type === 'image_url' ? IMAGE_SIZE_ESTIMATE : String(p.text || '').length;
  } else c = JSON.stringify(m.content || '').length;
  if (Array.isArray(m._images)) c += m._images.length * IMAGE_SIZE_ESTIMATE;
  return c + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0);
}

/** Copy of the history ready to send: private fields removed, old images and outputs trimmed to fit. */
function prepareMessages(messages, contextTokens, opts = {}) {
  let msgs = messages.map((m) => {
    const copy = {};
    for (const [k, v] of Object.entries(m)) if (!k.startsWith('_')) copy[k] = v;
    copy._kind = m._kind;
    if (m._images) copy._images = m._images;
    return copy;
  });

  // A damaged image would make the API refuse every request from now on: leave it out.
  for (const m of msgs) {
    if (!Array.isArray(m.content)) continue;
    const good = m.content.filter((p) => p.type !== 'image_url' || dataUrlOk(p.image_url && p.image_url.url));
    if (good.length === m.content.length) continue;
    m.content = good.some((p) => p.type === 'image_url')
      ? good
      : `${good.map((p) => p.text || '').join('\n')}\n[The image was left out: the file is damaged and cannot be decoded.]`.trim();
  }

  // Only the newest image stays an image.
  let seenImage = false;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (!Array.isArray(m.content) || !m.content.some((p) => p.type === 'image_url')) continue;
    if (seenImage) {
      const text = m.content.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
      m.content = `${text}\n${t('[gambar lama dihapus untuk menghemat konteks]')}`.trim();
    }
    seenImage = true;
  }

  const budget = Math.max(24000, (Number(contextTokens) || 32000) * 3 * 0.7);
  let total = msgs.reduce((s, m) => s + msgSize(m), 0);

  for (let i = 0; i < msgs.length - 6 && total > budget; i++) {
    const m = msgs[i];
    const isOutput = m.role === 'tool' || (m._kind === 'tool-result' && typeof m.content === 'string');
    if (isOutput && typeof m.content === 'string' && m.content.length > 600) {
      total -= m.content.length - 160;
      m.content = `${m.content.slice(0, 140)}\n${t('[output lama dipangkas]')}`;
    }
  }

  let dropped = false;
  while (total > budget && msgs.length > 2) {
    const cut = msgs.findIndex((m, i) => i > 0 && m.role === 'user' && !isToolResultMsg(m));
    if (cut <= 0) break;
    const removed = msgs.splice(0, cut);
    total -= removed.reduce((s, m) => s + msgSize(m), 0);
    dropped = true;
  }
  if (dropped && msgs[0] && msgs[0].role === 'user' && typeof msgs[0].content === 'string') {
    msgs[0].content = `${t('[Catatan: bagian awal percakapan ini dihapus agar muat di konteks model.]')}\n\n${msgs[0].content}`;
  }

  expandImages(msgs, { vision: opts.vision });

  return msgs
    .map((m) => {
      const { _kind, _images, ...rest } = m;
      if (rest.role === 'assistant') {
        rest.content = typeof rest.content === 'string' ? stripThinking(rest.content) : rest.content;
        // Some backends reject empty text: use null next to tool calls, drop empty answers.
        if (!rest.content) {
          if (rest.tool_calls && rest.tool_calls.length) rest.content = null;
          else return null;
        }
      }
      return rest;
    })
    .filter(Boolean);
}

/** Takes every image out of the history for good. Returns how many messages changed. */
function dropImages(messages) {
  let n = 0;
  for (const m of messages) {
    const note = '[Image removed: the API refused it. The file, if any, is still on disk.]';
    if (Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url')) {
      m.content = `${m.content.filter((p) => p.type === 'text').map((p) => p.text).join('\n')}\n${note}`.trim();
      n++;
    }
    if (Array.isArray(m._images) && m._images.length) {
      delete m._images;
      if (typeof m.content === 'string') m.content += `\n${note}`;
      n++;
    }
  }
  return n;
}

const TOO_LONG = /context (length|window)|maximum context|too many tokens|(prompt|input|request) (is )?too (long|large)|token limit|exceeds? .{0,40}tokens?/i;

const NET_RETRY_DELAYS = [1000, 2000, 4000, 8000, 15000];
const HTTP_RETRY_DELAYS = [2000, 5000, 12000];

function isNetworkError(e) {
  return !!(e && (e.network || /fetch failed|ECONNRESET|ETIMEDOUT|socket hang up|other side closed|terminated|net::ERR_/i.test(e.message || '')));
}

async function callWithRetry(fn, signal, onRetry) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (isAbort(e, signal)) throw e;
      const net = isNetworkError(e);
      const delays = net ? NET_RETRY_DELAYS : HTTP_RETRY_DELAYS;
      const retryable = net || [429, 500, 502, 503, 504].includes(e.status);
      if (!retryable || attempt >= delays.length) throw e;
      onRetry?.(e, delays[attempt], attempt + 1, delays.length);
      await sleep(delays[attempt], signal);
    }
  }
}

function addUsage(total, u) {
  const sum = total || { prompt_tokens: 0, completion_tokens: 0 };
  return {
    prompt_tokens: sum.prompt_tokens + (u.prompt_tokens || 0),
    completion_tokens: sum.completion_tokens + (u.completion_tokens || 0),
  };
}

function imagePart(img) {
  return { type: 'image_url', image_url: { url: `data:${img.mime};base64,${img.base64}` } };
}

/**
 * Runs one user turn: model call → tool calls → results → model call … until the
 * model answers without tools, the user stops it, or a limit is hit.
 * Returns 'done' | 'stopped' | 'denied' | 'error' | 'max-steps'.
 */
async function runAgent(opts) {
  const { session, userText, attachments = [], settings, client, models = [], emit, askPermission, signal, services, persist } = opts;
  const model = models.find((m) => m.id === session.model) || null;
  const tools = getTools(settings);
  const toolSchemas = tools.map(toOpenAiSchema);
  const maxSteps = Math.max(1, Number(settings.maxSteps) || 50);

  const add = (item) => {
    item.ts = item.ts || Date.now();
    session.items.push(item);
    emit({ type: 'item', item });
    return item;
  };
  const patch = (item, changes) => {
    Object.assign(item, changes);
    emit({ type: 'item-update', id: item.id, changes });
  };
  const remove = (item) => {
    session.items = session.items.filter((i) => i !== item);
    emit({ type: 'item-remove', id: item.id });
  };
  const notice = (level, text) => add({ type: 'notice', id: newId(), level, text });
  const save = async () => {
    session.updatedAt = Date.now();
    if (persist) await persist();
  };

  const userItem = { type: 'user', id: newId(), text: userText };
  if (attachments.length) userItem.attachments = attachmentsForUi(attachments);
  add(userItem);
  const userMsg = { role: 'user', content: composeUserText(userText, attachments) };
  const refs = imageRefs(attachments);
  if (refs.length) userMsg._images = refs;
  session.messages.push(userMsg);
  if (!session.titled) {
    session.title = makeTitle(userText || attachments.map((a) => a.name).join(', '));
    session.titled = true;
    emit({ type: 'session-meta', title: session.title });
  }
  await save();

  const project = loadProject(session.workdir);
  const toolCtx = {
    workdir: session.workdir,
    settings,
    model,
    signal,
    processes: services.processes,
    browser: services.browser,
  };

  for (let step = 0; step < maxSteps; step++) {
    if (signal.aborted) return 'stopped';
    const textMode = useTextMode(settings, model, session);
    const system = buildSystemPrompt({ workdir: session.workdir, settings, modelId: session.model, textMode, tools, project });
    const body = {
      model: session.model,
      messages: [{ role: 'system', content: system }, ...prepareMessages(session.messages, (model?.context || 32000) * (session.contextScale || 1), { vision: model ? !!model.vision : undefined })],
      venice_parameters: veniceParams(settings),
      stream_options: { include_usage: true },
    };
    if (!textMode) {
      body.tools = toolSchemas;
      body.tool_choice = 'auto';
    }
    const temp = parseFloat(settings.temperature);
    if (!Number.isNaN(temp)) body.temperature = temp;
    const maxTok = parseInt(settings.maxTokens, 10);
    if (maxTok > 0) body.max_completion_tokens = maxTok;

    const aItem = add({ type: 'assistant', id: newId(), content: '', reasoning: '', streaming: true, model: session.model });
    let result;
    let retryNotice = null; // one notice, updated in place, removed once the call goes through
    const dropRetryNotice = () => {
      if (retryNotice) remove(retryNotice);
      retryNotice = null;
    };
    try {
      result = await callWithRetry(
        () =>
          client.chatTurn(body, {
            signal,
            onDelta: (kind, text) => {
              aItem[kind] += text;
              emit({ type: 'item-delta', id: aItem.id, field: kind, text });
            },
          }),
        signal,
        (e, ms, n, max) => {
          patch(aItem, { content: '', reasoning: '' });
          const text = t('{error}. Mencoba lagi dalam {seconds} detik (percobaan {n} dari {max})…', { error: e.message, seconds: Math.round(ms / 1000), n, max });
          if (retryNotice) patch(retryNotice, { text });
          else retryNotice = notice('warn', text);
        },
      );
      dropRetryNotice();
    } catch (e) {
      dropRetryNotice();
      patch(aItem, { streaming: false });
      if (isAbort(e, signal)) {
        const partial = stripThinking(aItem.content).replace(/<tool_call>[\s\S]*$/i, '').trim();
        if (partial) session.messages.push({ role: 'assistant', content: partial });
        if (!aItem.content && !aItem.reasoning) remove(aItem);
        return 'stopped';
      }
      if (!textMode && e.status === 400 && /tool|function/i.test(e.message) && settings.toolMode !== 'native') {
        session.textMode = true;
        remove(aItem);
        notice('info', t('Model ini menolak tool calling bawaan. Beralih ke mode alat berbasis teks.'));
        step--;
        continue;
      }
      // Errors caused by something in the history would come back on every message, so the
      // history is repaired and the call repeated instead of leaving the chat stuck.
      if ([400, 413, 415, 422].includes(e.status)) {
        if (/image/i.test(e.message) && dropImages(session.messages)) {
          remove(aItem);
          notice('info', t('Venice menolak gambar di riwayat chat ini. Gambarnya dilepas dan permintaan diulang.'));
          await save();
          step--;
          continue;
        }
        if (TOO_LONG.test(e.message) && (session.contextScale || 1) > 0.15) {
          session.contextScale = (session.contextScale || 1) * 0.6;
          remove(aItem);
          notice('info', t('Riwayat chat terlalu panjang untuk model ini. Bagian lama dipangkas dan permintaan diulang.'));
          await save();
          step--;
          continue;
        }
      }
      if (!aItem.content && !aItem.reasoning) remove(aItem);
      notice(
        'error',
        isNetworkError(e)
          ? t('{error}. Sudah dicoba ulang {n} kali. Kirim pesan lagi (misalnya "lanjutkan") untuk meneruskan.', { error: e.message, n: NET_RETRY_DELAYS.length }) +
              (e.detail ? `\n${t('Detail: {detail}', { detail: e.detail })}` : '')
          : e.message,
      );
      return 'error';
    }

    let content = result.content;
    let calls = result.toolCalls;
    if (textMode) {
      // Parse outside the reasoning so a <tool_call> the model only "thought about" is not run.
      const parsed = parseTextToolCalls(stripThinking(content));
      calls = parsed.calls;
      content = parsed.content;
    }
    patch(aItem, { content: result.content, streaming: false });
    if (result.usage) {
      session.usage = addUsage(session.usage, result.usage);
      emit({ type: 'usage', usage: session.usage, last: result.usage });
    }

    const assistantMsg = { role: 'assistant', content };
    if (!textMode && calls.length) {
      assistantMsg.tool_calls = calls.map((c) => ({
        id: c.id,
        type: 'function',
        function: { name: c.function.name, arguments: c.function.arguments || '{}' },
      }));
    }
    session.messages.push(assistantMsg);

    if (!calls.length) {
      if (result.finishReason === 'length') notice('warn', t('Jawaban terpotong karena batas token. Ketik "lanjutkan" untuk meneruskan.'));
      else if (!stripThinking(content) && !aItem.reasoning.trim()) notice('warn', t('Model tidak memberi jawaban. Coba ulangi atau ganti model.'));
      await save();
      return 'done';
    }

    const textResults = [];
    const images = [];
    let halt = null;

    for (const call of calls) {
      const name = call.function.name;
      const record = (output) => {
        const out = truncateMiddle(String(output), MODEL_TOOL_OUTPUT_LIMIT);
        if (textMode) textResults.push({ name, output: out });
        else session.messages.push({ role: 'tool', tool_call_id: call.id, content: out });
      };
      if (halt) {
        record(halt === 'denied' ? 'Skipped: an earlier action in this turn was denied by the user.' : 'Cancelled by the user.');
        continue;
      }

      const tool = getTool(name);
      const args = tryParseJson(call.function.arguments);
      const tItem = add({
        type: 'tool',
        id: newId(),
        name,
        label: tool ? tool.label : name,
        args: args ?? call.function.arguments,
        summary: tool && args ? safeSummary(tool, args) : '',
        status: 'running',
        output: '',
      });

      if (!tool || !tools.includes(tool)) {
        const invalid = name === '__invalid__';
        patch(tItem, {
          status: 'error',
          label: invalid ? t('Panggilan alat rusak') : name,
          output: invalid ? t('Blok <tool_call> tidak berisi JSON yang valid.') : t('Alat "{name}" tidak tersedia.', { name }),
        });
        record(
          `Error: ${invalid ? 'the <tool_call> block was not valid JSON with "name" and "arguments".' : `unknown tool "${name}".`} ` +
            `Available tools: ${tools.map((x) => x.name).join(', ')}`,
        );
        continue;
      }
      if (!args) {
        patch(tItem, { status: 'error', output: t('Argumen dari model bukan JSON yang valid.') });
        record('Error: the arguments were not a valid JSON object. Call the tool again with valid JSON arguments.');
        continue;
      }

      const decision = decide(tool, args, {
        mode: normalizeMode(session.permissionMode || settings.permissionMode),
        workdir: session.workdir,
        alwaysAllow: session.alwaysAllow || [],
      });
      if (decision.action === 'ask') {
        const requestId = newId('perm_');
        patch(tItem, {
          status: 'waiting',
          permission: { requestId, reason: decision.reason, canAlways: !!decision.canAlways, alwaysLabel: decision.alwaysLabel || '', danger: !!decision.danger },
        });
        await save();
        const answer = (await askPermission(requestId, { kind: 'permission', danger: !!decision.danger })) || { decision: 'deny' };
        if (signal.aborted) {
          patch(tItem, { status: 'cancelled', permission: null, output: t('Dibatalkan') });
          record('Cancelled by the user.');
          halt = 'stopped';
          continue;
        }
        if (answer.decision === 'deny') {
          const fb = String(answer.feedback || '').trim();
          patch(tItem, { status: 'denied', permission: null, output: fb ? t('Ditolak: {feedback}', { feedback: fb }) : t('Ditolak') });
          record(`The user denied this action.${fb ? ` Their note: ${fb}` : ''} Do not retry it; wait for the user's instructions.`);
          halt = 'denied';
          continue;
        }
        if (answer.decision === 'always') grantAlways(session, decision);
        patch(tItem, { status: 'running', permission: null });
      }

      try {
        const res = await tool.execute(args, {
          ...toolCtx,
          onProgress: (text) => emit({ type: 'item-delta', id: tItem.id, field: 'live', text }),
          // ask_user: always waits for the user, whatever the permission mode.
          askUser: async (q) => {
            const requestId = newId('q_');
            patch(tItem, { status: 'waiting', question: { requestId, ...q } });
            await save();
            const res = (await askPermission(requestId, { kind: 'question' })) || { decision: 'deny' };
            patch(tItem, { status: 'running', question: null });
            if (signal.aborted) throw abortError();
            return res;
          },
        });
        const output = String(res.output ?? '');
        const changes = { status: res.ok === false ? 'error' : 'done', output: truncateMiddle(output, UI_OUTPUT_LIMIT) };
        if (res.display) changes.display = res.display;
        if (res.image) changes.image = `data:${res.image.mime};base64,${res.image.base64}`;
        patch(tItem, changes);
        record(output);
        if (res.image && model?.vision) images.push(res.image);
      } catch (e) {
        if (isAbort(e, signal)) {
          patch(tItem, { status: 'cancelled', output: t('Dibatalkan') });
          record('Cancelled by the user.');
          halt = 'stopped';
          continue;
        }
        const msg = String(e.message || e).split('\n')[0];
        patch(tItem, { status: 'error', output: msg });
        record(`Error: ${msg}`);
      }
    }

    if (textMode) {
      const text = formatTextToolResults(textResults);
      session.messages.push({
        role: 'user',
        _kind: 'tool-result',
        content: images.length ? [{ type: 'text', text }, ...images.map(imagePart)] : text,
      });
    } else if (images.length) {
      session.messages.push({
        role: 'user',
        _kind: 'tool-image',
        content: [{ type: 'text', text: 'Image(s) returned by the tool call above:' }, ...images.map(imagePart)],
      });
    }
    await save();
    if (halt) return halt;
  }

  notice('warn', t('Batas {n} langkah tercapai. Ketik "lanjutkan" jika ingin agen meneruskan.', { n: maxSteps }));
  return 'max-steps';
}

module.exports = { runAgent, prepareMessages, dropImages, makeTitle, useTextMode };
