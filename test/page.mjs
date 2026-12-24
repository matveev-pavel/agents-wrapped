// Runs the page script (assets/template.html) in a tiny fake DOM; shared by the tests.
import vm from 'node:vm';

// Runs the page script against a fake DOM and returns the slide ids, the slides' HTML, the slide events and a way to
// draw the share card (its texts are recorded).
export function runPage(html, search = '', { readyState = 'complete', url = 'https://matveev.ai/wrapped/demo/', calm = false, AudioContext, OfflineAudioContext, song = null } = {}) {
  const block = id => html.match(new RegExp(`<script id="${id}" type="application/json">([\\s\\S]*?)</script>`))[1];
  const from = html.indexOf('<script>\n"use strict";') + '<script>'.length, code = html.slice(from, html.indexOf('</script>', from));
  const els = new Map();
  const mk = (id) => {
    const e = {
      id, style: { setProperty() {} }, textContent: '', attrs: {}, dataset: {}, children: [], offsetWidth: 0, _html: '',
      classList: { add() {}, remove() {}, toggle() {} },
      get innerHTML() { return this._html; },
      set innerHTML(v) { this._html = v; if (id === 'slides') this.children = (v.match(/<section class="slide"/g) || []).map(() => mk()); },
      setAttribute(k, v) { this.attrs[k] = v; }, querySelector: () => mk(), querySelectorAll: s => (id === 'bars' && s === 'i' ? (e._html.match(/<i>/g) || []).map(() => mk()) : []),
      on: {}, addEventListener(type, fn) { this.on[type] = fn; }, getBoundingClientRect: () => ({ left: 0, right: 100, width: 100 }), closest: () => null,
    };
    return e;
  };
  const byId = id => { if (!els.has(id)) els.set(id, mk(id)); return els.get(id); };
  byId('wrapped-data').textContent = block('wrapped-data');
  byId('wrapped-locale').textContent = block('wrapped-locale');
  byId('wrapped-song').textContent = song ? JSON.stringify(song) : 'null'; // decoding 1 MB in every test would be slow
  const documentElement = { lang: '', dir: '', style: { setProperty() {} } };
  const cardTexts = [], events = [], ready = [], docOn = {}; let frame = null;
  const canvas = () => {
    const x = new Proxy({ font: '', measureText: s => ({ width: s.length * parseFloat(x.font.match(/(\d+)px/)[1]) * 0.6 }), fillText: s => cardTexts.push(s) },
      { get: (o, k) => (k in o ? o[k] : () => {}) });
    return { getContext: () => x, toBlob: done => done({}) };
  };
  const document = {
    documentElement, title: '', hidden: false, readyState,
    getElementById: byId, querySelector: s => byId(s.replace(/^#/, '')), querySelectorAll: () => [],
    addEventListener(type, fn) { docOn[type] = fn; if (type === 'DOMContentLoaded') ready.push(fn); },
    createElement: tag => (tag === 'canvas' ? canvas() : mk()), fonts: { load: async () => [], ready: Promise.resolve() },
  };
  const timers = [];
  class FakeURL extends URL { static createObjectURL() { return 'blob:card'; } static revokeObjectURL() {} }
  const ctx = {
    document, location: { search, protocol: new URL(url).protocol, hostname: new URL(url).hostname }, URL: FakeURL, URLSearchParams, CustomEvent, dispatchEvent: e => events.push(e), Intl, Math, Date, JSON, Promise, Object, Array, String, Number, Set, Map, RegExp,
    getComputedStyle: () => ({ getPropertyValue: () => '', animationDelay: '0s' }),
    requestAnimationFrame: fn => { if (fn.name === 'loop') frame = fn; return 0; }, performance: { now: () => 0 }, setTimeout: fn => { timers.push(fn); return 0; }, AudioContext, OfflineAudioContext, atob, Uint8Array, Element: class {}, setInterval: () => 0, clearInterval() {}, clearTimeout() {},
    navigator: {}, console, matchMedia: q => ({ matches: calm && /reduced-motion/.test(q) }),
  };
  ctx.window = ctx;
  vm.runInNewContext(code, ctx, { filename: 'template.html' });
  // non-breaking spaces are checked on their own; everywhere else they read as plain ones
  const plain = s => s.replace(/\u00a0/g, ' ');
  const card = async () => { cardTexts.length = 0; await ctx.wrapped.card(0); return cardTexts.map(plain); };
  return { ids: ctx.wrapped.ids, sections: byId('slides').children, slides: plain(byId('slides').innerHTML), rawSlides: byId('slides').innerHTML, title: document.title, lang: documentElement.lang, dir: documentElement.dir,
    go: i => ctx.wrapped.go(i), act: name => ctx.wrapped.music(name), resumeAfter: ms => ctx.wrapped.answered(ms), card, events, el: byId, document, on: docOn, timers, frame: now => frame(now), get idx() { return ctx.wrapped.idx; }, domReady: () => ready.forEach(fn => fn()) };
}
