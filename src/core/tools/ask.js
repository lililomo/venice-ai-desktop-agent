'use strict';

const { t } = require('../../shared/i18n');

/**
 * ask_user: the agent asks the user a question, usually with options to pick from.
 * It always waits for the user, whatever the permission mode (even "bypass"):
 * permission modes only decide yes/no confirmations, never real choices.
 */

function cleanOptions(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const o of raw) {
    const text = typeof o === 'string' ? o : o && typeof o === 'object' ? o.label || o.text || o.value || '' : String(o ?? '');
    const s = String(text).replace(/\s+/g, ' ').trim().slice(0, 200);
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= 8) break;
  }
  return out;
}

const askUser = {
  name: 'ask_user',
  kind: 'question',
  get label() {
    return t('Pertanyaan');
  },
  description:
    'Ask the user a question and wait for the answer. Use it when you need a decision or information only the user has, ' +
    'for example choosing between approaches, files or settings: give 2-6 short options. The user can also type their own answer. ' +
    'Do NOT use it to ask permission to run a command or edit a file; the app asks the user itself when that is needed. ' +
    'Do not ask about things you can find out yourself with the other tools.',
  parameters: {
    type: 'object',
    properties: {
      question: { type: 'string', description: 'The question, in the user\'s language.' },
      options: { type: 'array', items: { type: 'string' }, description: 'Optional: 2-6 short answers to choose from.' },
      multiple: { type: 'boolean', description: 'Optional: allow choosing more than one option (default false).' },
    },
    required: ['question'],
  },
  summarize: (a) => String(a.question || ''),
  async execute(args, ctx) {
    const question = String(args.question || '').trim();
    if (!question) throw new Error(t('Parameter "{name}" wajib diisi.', { name: 'question' }));
    if (typeof ctx.askUser !== 'function') throw new Error(t('Tidak ada pengguna yang bisa menjawab.'));
    const options = cleanOptions(args.options);
    const multiple = !!args.multiple && options.length > 1;
    const res = (await ctx.askUser({ question, options, multiple })) || {};
    const answer = String(res.answer || '').trim();
    if (res.decision !== 'answer' || !answer) {
      return {
        output: 'The user skipped this question without answering. Do not ask it again right away; continue with the most reasonable choice and say which one you took, or stop and explain what you need.',
        display: { kind: 'answer', question, answer: '', skipped: true },
      };
    }
    return { output: `The user answered: ${answer}`, display: { kind: 'answer', question, answer } };
  },
};

module.exports = { askUser, cleanOptions };
