/*
 * Tiny translation helper shared by the main process, the agent core and the window.
 *
 * Source strings stay in Indonesian (the app's original language) and double as keys:
 *   t('Sesi baru')                              -> 'New session' when the language is English
 *   t('Folder tidak ditemukan: {path}', {path}) -> placeholders in {braces}
 * A key without a translation falls back to the Indonesian text.
 *
 * Works as a CommonJS module (Node/Electron main) and as a plain <script> in the window
 * (exposes window.I18n). Dictionaries live in lang-en-*.js next to this file.
 */
(function (root, factory) {
  const mod = factory();
  if (typeof module === 'object' && module.exports) module.exports = mod;
  else root.I18n = mod;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const LANGS = ['id', 'en'];
  const DICTS = { en: {} };
  let lang = 'id';

  function add(code, entries) {
    DICTS[code] = Object.assign(DICTS[code] || {}, entries || {});
  }

  function normalizeLang(l) {
    return l === 'en' ? 'en' : 'id';
  }

  function setLang(l) {
    lang = normalizeLang(l);
    return lang;
  }

  function getLang() {
    return lang;
  }

  function fill(s, params) {
    if (!params) return s;
    return s.replace(/\{(\w+)\}/g, (m, k) => (Object.prototype.hasOwnProperty.call(params, k) ? String(params[k]) : m));
  }

  function t(key, params) {
    const dict = DICTS[lang];
    const s = lang !== 'id' && dict && Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : key;
    return fill(String(s), params);
  }

  /** BCP-47 locale for dates and numbers. */
  function locale() {
    return lang === 'en' ? 'en-US' : 'id-ID';
  }

  function has(key, code = 'en') {
    return !!DICTS[code] && Object.prototype.hasOwnProperty.call(DICTS[code], key);
  }

  const api = { t, setLang, getLang, normalizeLang, locale, add, has, LANGS, DICTS };

  // In Node the dictionaries are loaded right away; in the window they are separate <script>s.
  if (typeof module === 'object' && module.exports && typeof require === 'function') {
    add('en', require('./lang-en-core'));
    add('en', require('./lang-en-ui'));
  }
  return api;
});
