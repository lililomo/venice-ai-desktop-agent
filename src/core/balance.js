'use strict';

/**
 * Venice API balance.
 *
 * Two sources:
 *  - GET /billing/balance: the full picture (USD, DIEM, bundled and earned credits).
 *    Venice only answers it for ADMIN keys; an ordinary (inference) key gets 401.
 *  - x-venice-balance-usd / x-venice-balance-diem headers on every successful model
 *    call (the balance before that call). Works with any key, but has no credits.
 * A 402 from a model call means the balance has run out.
 */

function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : parseFloat(String(v));
  return Number.isFinite(n) ? n : null;
}

/** Fields of a GET /billing/balance response, or null if it is not one. */
function parseBalanceResponse(json) {
  if (!json || typeof json !== 'object' || !json.balances || typeof json.balances !== 'object') return null;
  const b = json.balances;
  return {
    canConsume: typeof json.canConsume === 'boolean' ? json.canConsume : null,
    currency: typeof json.consumptionCurrency === 'string' ? json.consumptionCurrency : null,
    usd: num(b.usd),
    diem: num(b.diem),
    bundledCredits: num(b.bundledCredits),
    earnedCredits: num(b.earnedCredits),
    diemAllocation: num(json.diemEpochAllocation),
  };
}

/** Balance headers of a model call, or null when Venice sent none. */
function parseBalanceHeaders(headers) {
  if (!headers || typeof headers.get !== 'function') return null;
  const usd = num(headers.get('x-venice-balance-usd'));
  const diem = num(headers.get('x-venice-balance-diem'));
  if (usd === null && diem === null) return null;
  return { usd, diem };
}

function isAdminKeyError(err) {
  if (!err) return false;
  if (err.status !== 401 && err.status !== 403) return false;
  return /admin/i.test(`${err.raw || ''} ${err.message || ''}`);
}

const EMPTY = {
  status: 'none', // none | unknown | ok | empty | error
  source: null, // endpoint | headers | null
  canConsume: null,
  currency: null,
  usd: null,
  diem: null,
  bundledCredits: null,
  earnedCredits: null,
  diemAllocation: null,
  adminRequired: false,
  error: '',
  at: 0,
};

/** Sum of everything that can still be spent, in USD (each unit is worth $1). */
function totalOf(s) {
  const parts = [s.usd, s.diem, s.bundledCredits, s.earnedCredits].filter((v) => v !== null);
  return parts.length ? parts.reduce((a, b) => a + b, 0) : null;
}

class BalanceTracker {
  constructor(onChange) {
    this.onChange = onChange || (() => {});
    this.state = { ...EMPTY };
    this.endpoint = 'untried'; // untried | ok | admin-required | failed
  }

  snapshot() {
    return { ...this.state, total: totalOf(this.state) };
  }

  set(changes) {
    this.state = { ...this.state, ...changes };
    this.onChange(this.snapshot());
  }

  /** Forget everything (no key, or the key changed). */
  reset(hasKey) {
    this.endpoint = 'untried';
    this.state = { ...EMPTY, status: hasKey ? 'unknown' : 'none' };
    this.onChange(this.snapshot());
  }

  fromEndpoint(parsed) {
    this.endpoint = 'ok';
    const total = totalOf(parsed);
    const empty = parsed.canConsume === false || (parsed.canConsume === null && total !== null && total <= 0);
    this.set({ ...parsed, status: empty ? 'empty' : 'ok', source: 'endpoint', adminRequired: false, error: '', at: Date.now() });
  }

  endpointFailed(err) {
    const admin = isAdminKeyError(err);
    this.endpoint = admin ? 'admin-required' : 'failed';
    if (this.state.source) {
      // Keep the figures we already have from the model calls.
      this.set({ adminRequired: admin, error: admin ? '' : err.message || String(err) });
    } else {
      this.set({ status: admin ? 'unknown' : 'error', adminRequired: admin, error: admin ? '' : err.message || String(err) });
    }
  }

  fromHeaders(h) {
    if (!h) return;
    const changes = { usd: h.usd, diem: h.diem, canConsume: true, error: '', at: Date.now() };
    if (this.state.source === 'endpoint') {
      // Keep the credit figures from the endpoint; it is refreshed after the run.
      this.set({ ...changes, status: 'ok' });
    } else {
      this.set({ ...changes, status: 'ok', source: 'headers' });
    }
  }

  insufficient() {
    this.set({ status: 'empty', canConsume: false, at: Date.now() });
  }
}

module.exports = { BalanceTracker, parseBalanceResponse, parseBalanceHeaders, isAdminKeyError, totalOf };
