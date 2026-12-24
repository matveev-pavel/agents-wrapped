process.env.TZ = 'Europe/Berlin'; // fixtures were written in this time zone; day and year boundaries depend on it
// Rendering: the page builds for en, ru, ja, ar (the template's script runs in a tiny fake DOM), no AIS, no
// untranslated strings, private mode hides names, old JSON still renders, buildData emits keys instead of text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { renderHtml, render, upgradeLegacy } from '../scripts/lib/render.mjs';
import { loadLocale, flatten, BUILTIN_DIR } from '../scripts/lib/i18n.mjs';
import { buildData } from '../scripts/lib/build.mjs';
import { newAgg, scorePrompt, scoreReply, categorize } from '../scripts/lib/common.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = JSON.parse(fs.readFileSync(path.join(HERE, 'sample', 'wrapped-sample.json'), 'utf8'));
const EN = JSON.parse(fs.readFileSync(path.join(BUILTIN_DIR, 'en.json'), 'utf8'));
const RU = JSON.parse(fs.readFileSync(path.join(BUILTIN_DIR, 'ru.json'), 'utf8'));
const clone = o => JSON.parse(JSON.stringify(o));

// Test dictionaries for ja / ar: English text with the plural categories those languages need (real translations are
// made by the user's agent and live outside the repo).
function fakeLocaleDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrapped-render-'));
  const reshape = (o, cats) => { for (const [k, v] of Object.entries(o)) if (v && typeof v === 'object') {
    if (Object.keys(v).every(c => ['zero', 'one', 'two', 'few', 'many', 'other'].includes(c))) o[k] = Object.fromEntries(cats.map(c => [c, v[c] || v.other]));
    else reshape(v, cats); } return o; };
  fs.writeFileSync(path.join(dir, 'ja.json'), JSON.stringify(reshape(clone(EN), ['other'])));
  fs.writeFileSync(path.join(dir, 'ar.json'), JSON.stringify(reshape(clone(EN), ['zero', 'one', 'two', 'few', 'many', 'other'])));
  return dir;
}

// Runs the page script against a fake DOM and returns the slide ids, the slides' HTML, the slide events and a way to
// draw the share card (its texts are recorded).
function runPage(html, search = '', { readyState = 'complete', url = 'https://matveev.ai/wrapped/demo/', calm = false } = {}) {
  const block = id => html.match(new RegExp(`<script id="${id}" type="application/json">([\\s\\S]*?)</script>`))[1];
  const code = html.slice(html.indexOf('<script>\n"use strict";') + '<script>'.length, html.lastIndexOf('</script>'));
  const els = new Map();
  const mk = (id) => {
    const e = {
      id, style: { setProperty() {} }, textContent: '', attrs: {}, dataset: {}, children: [], offsetWidth: 0, _html: '',
      classList: { add() {}, remove() {}, toggle() {} },
      get innerHTML() { return this._html; },
      set innerHTML(v) { this._html = v; if (id === 'slides') this.children = (v.match(/<section class="slide"/g) || []).map(() => mk()); },
      setAttribute(k, v) { this.attrs[k] = v; }, querySelector: () => mk(), querySelectorAll: () => [],
      addEventListener() {}, getBoundingClientRect: () => ({ left: 0, right: 100, width: 100 }), closest: () => null,
    };
    return e;
  };
  const byId = id => { if (!els.has(id)) els.set(id, mk(id)); return els.get(id); };
  byId('wrapped-data').textContent = block('wrapped-data');
  byId('wrapped-locale').textContent = block('wrapped-locale');
  const documentElement = { lang: '', dir: '', style: { setProperty() {} } };
  const cardTexts = [], events = [], ready = [];
  const canvas = () => {
    const x = new Proxy({ font: '', measureText: s => ({ width: s.length * parseFloat(x.font.match(/(\d+)px/)[1]) * 0.6 }), fillText: s => cardTexts.push(s) },
      { get: (o, k) => (k in o ? o[k] : () => {}) });
    return { getContext: () => x, toBlob: done => done({}) };
  };
  const document = {
    documentElement, title: '', hidden: false, readyState,
    getElementById: byId, querySelector: s => byId(s.replace(/^#/, '')), querySelectorAll: () => [],
    addEventListener(type, fn) { if (type === 'DOMContentLoaded') ready.push(fn); },
    createElement: tag => (tag === 'canvas' ? canvas() : mk()), fonts: { load: async () => [], ready: Promise.resolve() },
  };
  class FakeURL extends URL { static createObjectURL() { return 'blob:card'; } static revokeObjectURL() {} }
  const ctx = {
    document, location: { search, protocol: new URL(url).protocol, hostname: new URL(url).hostname }, URL: FakeURL, URLSearchParams, CustomEvent, dispatchEvent: e => events.push(e), Intl, Math, Date, JSON, Promise, Object, Array, String, Number, Set, Map, RegExp,
    getComputedStyle: () => ({ getPropertyValue: () => '', animationDelay: '0s' }),
    requestAnimationFrame: () => 0, performance: { now: () => 0 }, setTimeout: () => 0, setInterval: () => 0, clearInterval() {}, clearTimeout() {},
    navigator: {}, console, matchMedia: q => ({ matches: calm && /reduced-motion/.test(q) }),
  };
  ctx.window = ctx;
  vm.runInNewContext(code, ctx, { filename: 'template.html' });
  // non-breaking spaces are checked on their own; everywhere else they read as plain ones
  const plain = s => s.replace(/\u00a0/g, ' ');
  const card = async () => { cardTexts.length = 0; await ctx.wrapped.card(0); return cardTexts.map(plain); };
  return { ids: ctx.wrapped.ids, sections: byId('slides').children, slides: plain(byId('slides').innerHTML), rawSlides: byId('slides').innerHTML, title: document.title, lang: documentElement.lang, dir: documentElement.dir,
    go: i => ctx.wrapped.go(i), card, events, domReady: () => ready.forEach(fn => fn()) };
}

const allStrings = dict => Object.values(flatten(dict)).flatMap(v => typeof v === 'string' ? [v] : Object.values(v));
const keyRe = new RegExp(`\\b(?:${Object.keys(EN).join('|')})\\.[a-z][A-Za-z.]*[A-Za-z]\\b`);

for (const lang of ['en', 'ru', 'ja', 'ar']) {
  test(`renders the sample in ${lang}`, () => {
    const loc = loadLocale(lang, { userDir: fakeLocaleDir() });
    assert.equal(loc.lang, lang); assert.equal(loc.fallback, false);
    const { html } = renderHtml(SAMPLE, { locale: loc });
    assert.match(html, new RegExp(`<html lang="${lang}" dir="${lang === 'ar' ? 'rtl' : 'ltr'}">`));
    assert.ok(!/AIS/.test(html), 'no AIS in the page');
    for (const search of ['', '?demo=1']) {
      const page = runPage(html, search);
      assert.equal(page.lang, lang); assert.equal(page.dir, lang === 'ar' ? 'rtl' : 'ltr');
      for (const id of ['cover', 'first', 'crew', 'timeline', 'where', 'launcher-t3code', 'launcher-bb', 'agent-claude', 'value', 'value-split', 'persona', 'summary']) assert.ok(page.ids.includes(id), `${search} slide ${id}`);
      assert.equal(page.ids.includes('toppct'), search === '?demo=1', 'top-% slide only when value.topPct is set');
      assert.ok(!/undefined|NaN|\[object /.test(page.slides), 'no undefined/NaN in slides');
      const raw = page.slides.match(keyRe); assert.equal(raw, null, `untranslated key ${raw}`);
      if (lang === 'en') assert.ok(!/[\u0400-\u04FF]/.test(page.slides + page.title), 'no Cyrillic in the English page');
      if (lang === 'ru') {
        const enOnly = allStrings(EN).filter(s => s.length >= 12 && !allStrings(RU).includes(s)).map(s => s.split(/\{\w+\}/).sort((a, b) => b.length - a.length)[0]).filter(s => s.trim().length >= 10);
        const leaked = enOnly.filter(s => page.slides.includes(s.replace(/&/g, '&amp;').replace(/'/g, '&#39;').replace(/"/g, '&quot;')));
        assert.deepEqual(leaked, [], 'no English strings in the Russian page');
        assert.match(page.slides, /с агентами/);
      }
    }
  });
}

test('unknown language falls back to English; the dictionary reaches the page', () => {
  const loc = loadLocale('xx-YY', { userDir: fakeLocaleDir() });
  assert.equal(loc.fallback, true);
  const page = runPage(renderHtml(SAMPLE, { locale: loc }).html);
  assert.equal(page.lang, 'en'); assert.match(page.slides, /Let&#39;s go/);
});

test('private mode: no project names, first prompt or chat titles in the page', () => {
  const d = clone(SAMPLE); d.private = true;
  d.projects[0].name = 'a-very-long-project-name-that-should-be-truncated-on-the-slide';
  d.chat = { conversations: 3, messages: 40, longest: { name: 'Secret chat title', messages: 20 } };
  const { html } = renderHtml(d, { locale: 'en' });
  for (const s of ['a-very-long-project-name', 'mobile-app', 'set up a small blog', 'Secret chat title']) assert.ok(!html.includes(s), s);
  const page = runPage(html);
  assert.ok(!page.ids.includes('first'));
  assert.match(page.slides, /Project 1/);
  assert.match(page.slides, /Longest chat: 20 messages/);
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'wrapped-out-'));
  const r = render(d, out, 'p', { locale: 'ru' });
  assert.ok(!fs.readFileSync(r.jsonPath, 'utf8').includes('mobile-app'), 'the JSON next to the page is stripped too');
  assert.match(fs.readFileSync(r.htmlPath, 'utf8'), /<html lang="ru" dir="ltr">/);
});

test('old JSON (English names, bbInfo) is upgraded and renders', () => {
  const old = clone(SAMPLE);
  delete old.where; delete old.launchers;
  old.brand = 'ИИ'; old.sourceId = 'all';
  old.useCases = [{ name: 'Fixing bugs', share: 0.6 }, { name: 'Everything else', share: 0.4 }];
  old.clock = { ...old.clock, labelKey: undefined, label: 'Night Owl', peakLabel: '11 PM' };
  old.personality = { key: 'owl', name: 'The Night Owl', runnerUp: 'The Shipper', legend: [{ letter: 'B' }, { letter: 'S' }, { letter: 'O' }, { letter: 'Q' }], traits: [{ label: 'Night owl', value: 0.5 }] };
  old.lineup = old.lineup.map(({ via, ...a }) => ({ ...a, bbHours: a.id === 'claude' ? 100 : 0 }));
  old.bbInfo = { firstDay: '2026-10-12', hours: 120, prompts: 900, threads: 400, childThreads: 120, interThreadMessages: 50, shareSince: 0.8, providers: [{ name: 'Claude Code', hours: 100 }] };
  const up = upgradeLegacy(old);
  assert.deepEqual(up.useCases.map(u => u.key), ['bugs', 'other']);
  assert.equal(up.clock.labelKey, 'owl'); assert.equal(up.personality.runnerUp, 'shipper'); assert.equal(up.personality.code, 'BSOQ');
  assert.equal(up.personality.traits[0].key, 'night'); assert.equal(up.bbInfo, undefined);
  assert.equal(up.launchers[0].id, 'bb'); assert.ok(up.where.find(w => w.via === 'bb'));
  const page = runPage(renderHtml(old, { locale: 'ru' }).html);
  for (const id of ['where', 'launcher-bb', 'timeline']) assert.ok(page.ids.includes(id), id);
  assert.match(page.slides, /Ночная сова/); assert.match(page.slides, /Исправление багов/);
  assert.ok(!/ИИ/.test(page.slides));
});

test('the template has no AIS and no assets/ais-logo files', () => {
  const tpl = fs.readFileSync(path.join(HERE, '..', 'assets', 'template.html'), 'utf8');
  assert.ok(!/AIS|__AIS_LOGO|Presented by|От команды/.test(tpl));
  assert.deepEqual(fs.readdirSync(path.join(HERE, '..', 'assets')).filter(f => /ais|legacy/i.test(f)), []);
  assert.ok(!/[\u0400-\u04FF]/.test(tpl), 'visible text lives in locales/, not in the template');
});

test('buildData returns keys, not text; private mode drops names', () => {
  const A = newAgg();
  scorePrompt(A, 'please fix the bug, спасибо'); scoreReply(A, 'You are absolutely right.');
  A.prompts = 3; A.hours[22] = 3; A.weekdays[1] = 3;
  A.days['2026-03-02'] = { prompts: 3, msgs: 4, minutes: 30, tokens: 100, sessions: 1 };
  A.sessions.push({ project: 'secret-project', activeMin: 30, prompts: 3, start: new Date(2026, 2, 2, 22).getTime(), cat: categorize('fix this bug please') });
  A.firstPrompt = { ts: new Date(2026, 2, 2, 22).getTime(), text: 'fix this bug please', project: 'secret-project' };
  const minuteMap = new Uint8Array(367 * 1440); for (let i = 0; i < 30; i++) minuteMap[60 * 24 * 60 + 22 * 60 + i] = 1;
  const d = buildData({ A, minuteMap, extra: { x: 1 } }, { year: 2026, name: 'Sam' });
  assert.equal(d.useCases[0].key, 'bugs'); assert.equal(d.useCases[0].name, undefined);
  assert.equal(d.clock.labelKey, 'owl'); assert.equal(d.clock.label, undefined); assert.equal(d.clock.peakLabel, undefined);
  assert.ok(d.personality.key && !d.personality.name && !d.personality.desc && !d.personality.legend);
  assert.ok(d.personality.traits.every(t => t.key && !t.label));
  assert.equal(d.projects[0].name, 'secret-project'); assert.equal(d.firstPrompt.text, 'fix this bug please');
  assert.equal(d.receipts.please, 1); assert.equal(d.receipts.thanks, 1); assert.equal(d.receipts.absolutelyRight, 1);
  const p = buildData({ A, minuteMap, extra: { x: 1 } }, { year: 2026, name: 'Sam', private: true });
  assert.equal(p.private, true); assert.equal(p.firstPrompt, null); assert.equal(p.projects[0].name, null);
  assert.equal(p.longestSession.project, null); assert.deepEqual(p.extra, {});
  assert.ok(!JSON.stringify(p).includes('secret-project'));
});

test('receipts count prompts in EN, RU, ES, DE, FR, PT, ZH, JA', () => {
  const A = newAgg();
  const prompts = ['please help', 'пожалуйста', 'por favor', 'bitte', "s'il te plaît", '请帮我', 'これを直してください',
    'thanks!', 'спасибо', 'gracias', 'danke', 'merci', 'obrigado', '谢谢', 'ありがとう',
    'это не работает', 'no funciona', 'funktioniert nicht', 'ne marche pas', '不对',
    'вау, идеально', 'perfecto', '完璧', 'блин, сорри', 'УБЕРИ ЭТО НЕМЕДЛЕННО ОТСЮДА'];
  for (const p of prompts) scorePrompt(A, p);
  assert.equal(A.please, 7); assert.equal(A.thanks, 8); assert.equal(A.pushback, 5); assert.equal(A.wow, 3);
  assert.equal(A.sorry, 1); assert.equal(A.allCaps, 1);
  // word boundaries: "type", "plotting", "classy" must not count
  const B = newAgg(); for (const p of ['type this', 'plotting', 'thankless task', 'perfectly normal', 'бланк']) scorePrompt(B, p);
  assert.equal(B.please + B.thanks + B.wow + B.swears, 0);
});

const CTA = { url: 'https://matveev.ai/wrapped#install', label: 'Make <your> own' };

test('call to action: only with a cta in the data, as the main button', () => {
  const plain = runPage(renderHtml(SAMPLE, { locale: 'en' }).html).slides;
  assert.ok(!/<a[ >]/.test(plain), 'no links without a cta');
  assert.match(plain, /<button id="saveBtn">/);
  const slides = runPage(renderHtml({ ...SAMPLE, cta: CTA }, { locale: 'en' }).html).slides;
  assert.match(slides, /<a id="ctaBtn" class="cta" href="https:\/\/matveev\.ai\/wrapped#install">Make &lt;your&gt; own<\/a>\s*<div class="actions"><button id="saveBtn" class="ghost">/);
  assert.equal(slides.match(/<a /g).length, 1);
});

test('call to action: anything but an http(s) link is ignored', () => {
  for (const cta of [{ url: 'javascript:alert(1)', label: 'x' }, { url: ' JaVaScRiPt:alert(1)', label: 'x' }, { url: 'data:text/html,hi', label: 'x' },
    { url: '/wrapped', label: 'x' }, { url: 'file:///etc/passwd', label: 'x' }, { url: CTA.url, label: '  ' }, { url: CTA.url }, { label: 'x' }]) {
    const slides = runPage(renderHtml({ ...SAMPLE, cta }, { locale: 'en' }).html).slides;
    assert.ok(!/<a[ >]/.test(slides), JSON.stringify(cta));
    assert.match(slides, /<button id="saveBtn">/);
  }
  const quoted = runPage(renderHtml({ ...SAMPLE, cta: { url: 'https://example.com/"><img src=x>', label: 'x' } }, { locale: 'en' }).html).slides;
  assert.ok(!quoted.includes('<img src=x>'), 'the url cannot break out of the attribute');
});

test('call to action: another domain opens in a new tab, the page\'s own in the same one', () => {
  const html = renderHtml({ ...SAMPLE, cta: CTA }, { locale: 'en' }).html;
  const links = url => runPage(html, '', { url }).slides.match(/<a [^>]*>/g);
  const href = 'href="https://matveev.ai/wrapped#install"';
  assert.deepEqual(links('https://matveev.ai/wrapped/demo/'), [`<a id="ctaBtn" class="cta" ${href}>`]);
  for (const url of ['https://example.com/demo/', 'file:///Users/alice/agents-wrapped/2026/wrapped-2026.html']) {
    const away = `${href} target="_blank" rel="noopener"`;
    assert.deepEqual(links(url), [`<a id="ctaBtn" class="cta" ${away}>`], url);
  }
});

test('every shown slide is announced with wrapped:slide', () => {
  const html = renderHtml(SAMPLE, { locale: 'en' }).html;
  const page = runPage(html);
  const total = page.ids.length;
  const detail = () => page.events.map(e => ({ type: e.type, ...e.detail }));
  assert.deepEqual(detail(), [{ type: 'wrapped:slide', id: 'cover', index: 0, total }]);
  page.go(2);
  assert.deepEqual(detail().slice(1).map(d => [d.id, d.index]), [[page.ids[1], 1], [page.ids[2], 2]]); // go() starts the show first
  const loading = runPage(html, '', { readyState: 'loading' });
  assert.equal(loading.events.length, 0, 'the cover waits for deferred scripts');
  loading.domReady();
  assert.equal(loading.events[0].detail.id, 'cover');
});

test('only the shown slide takes focus and keys', () => {
  const page = runPage(renderHtml({ ...SAMPLE, cta: CTA }, { locale: 'en' }).html);
  assert.equal(page.slides.match(/<section class="slide" data-i="\d+" inert /g).length, page.ids.length, 'every slide starts inert');
  const reachable = () => page.sections.flatMap((s, i) => (s.inert ? [] : [page.ids[i]]));
  assert.deepEqual(reachable(), ['cover']);
  for (const id of ['quiz', 'summary', 'hours']) { page.go(page.ids.indexOf(id)); assert.deepEqual(reachable(), [id]); }
});

test('the share card does not address the person who posts it', async () => {
  for (const [lang, you, want] of [['ru', /тво|(?<![а-яё])ты(?![а-яё])/i, ['Sam · 2026', 'с ИИ-агентами', 'Мой тип', 'часов с агентами', 'топ в Claude Code']],
    ['en', /\byour?\b/i, ["Sam's 2026", 'with AI agents', 'My type', 'hours with agents', 'of Claude Code users']]]) {
    const texts = await runPage(renderHtml({ ...SAMPLE, value: { ...SAMPLE.value, topPct: 0.5 } }, { locale: lang }).html).card();
    assert.ok(!texts.some(s => you.test(s)), texts.join(' | '));
    for (const w of want) assert.ok(texts.includes(w), `${lang}: ${w} in ${texts.join(' | ')}`);
  }
  // one product: nothing addresses anyone, the usual strings are used
  const one = clone(SAMPLE); one.lineup = []; one.sourceId = one.origin = 'claude'; one.product = 'Claude Code';
  const texts = await runPage(renderHtml(one, { locale: 'en' }).html).card();
  assert.ok(texts.includes('with Claude Code') && texts.includes('My type with Claude Code'), texts.join(' | '));
});

test('a translation made for an older version: strings with unknown placeholders and missing keys are shown in English', async () => {
  const dict = clone(RU);
  dict.crew.title = '{agent} — {share} времени.';           // 1.0.1 had {share} here
  dict.persona.type.architect.tagline = 'лишний ключ';
  delete dict.where.title;
  for (const k of Object.keys(dict.card)) if (k.endsWith('All')) delete dict.card[k];
  const page = runPage(renderHtml(SAMPLE, { locale: { lang: 'ru', dict, base: EN } }).html);
  assert.ok(!/\{\w+\}/.test(page.slides), page.slides.match(/.{40}\{\w+\}.{40}/)?.[0]);
  assert.match(page.slides, /6 agents\. Claude Code leads/);
  assert.match(page.slides, /Where the work happened/);
  assert.match(page.slides, /Где|Мелочи года/);
  const texts = await page.card();
  assert.ok(texts.includes('with AI agents') && texts.includes('My type') && texts.includes('hours with agents'), texts.join(' | '));
  assert.ok(!texts.some(s => /card\.|\{\w+\}/.test(s)), texts.join(' | '));
});

test('an English dictionary of the user\'s own may be incomplete', () => {
  const dict = clone(EN); delete dict.where.title;
  const page = runPage(renderHtml(SAMPLE, { locale: { lang: 'en', dict, base: EN } }).html);
  assert.match(page.slides, /Where the work happened/);
});

// one idea per slide: no teaser slides, no small caption above a title, the credit only on the card
test('slides carry no extra captions', async () => {
  for (const lang of ['en', 'ru']) {
    const d = { ...SAMPLE, credit: 'agents-wrapped · matveev.ai/wrapped' };
    const page = runPage(renderHtml(d, { locale: lang }).html);
    assert.ok(!page.ids.some(id => /tease|intro/.test(id)));
    assert.ok(!/class="[^"]*\b(kicker|quip|credit|brandline)\b/.test(page.slides));
    assert.ok(!page.slides.includes(d.credit));
    assert.ok((await page.card()).includes(d.credit));
  }
});

test('lines do not break before a dash or after a number, and month names under the chart stay short', () => {
  const page = runPage(renderHtml(SAMPLE, { locale: 'ru' }).html);
  assert.match(page.rawSlides, /Рекордный день\u00a0— 14/);
  assert.match(page.rawSlides, /214\u00a0дней с\u00a0агентами/);
  assert.ok(!page.rawSlides.includes(' — '), 'the space before a dash does not break');
  const months = html => html.match(/<div class="tlm">(.*?)<\/div>/)[1].replace(/<[^>]+>/g, ' ').trim().split(/\s+/);
  assert.deepEqual(months(page.slides), ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек']);
});

test('the card of a 1.0.0 translation has no "your"', async () => {
  const dict = clone(EN);
  for (const k of Object.keys(dict.card)) if (k.endsWith('All')) delete dict.card[k];
  Object.assign(dict.brand, { all: 'your agents', allWith: 'with your agents', allGen: 'your agents' });
  const texts = await runPage(renderHtml(SAMPLE, { locale: { lang: 'de', dict, base: EN } }).html).card();
  assert.ok(!texts.some(s => /\byour?\b/i.test(s)), texts.join(' | '));
});

test('the model slide names what its shares count: replies, tokens, or nothing when an old JSON does not say', () => {
  const line = change => { const d = clone(SAMPLE); change(d); return runPage(renderHtml(d, { locale: 'en' }).html).slides; };
  assert.match(line(() => {}), />41% of replies</);
  assert.match(line(d => { d.modelsBy = 'tokens'; }), />41% of tokens</);
  assert.match(line(d => { delete d.modelsBy; d.models.forEach(m => { m.msgs = 0; m.tokens = 5; }); }), />41% of tokens</);
  assert.match(line(d => { delete d.modelsBy; d.models[0].msgs = 9; }), />41% of replies</);
  assert.match(line(d => { delete d.modelsBy; }), />41%<\/div>/);
  const A = newAgg(); A.models = { 'gpt-6.2-sol': { input: 75, output: 0, cacheRead: 0, cacheWrite: 0, msgs: 0, usd: 0 } };
  const minuteMap = new Uint8Array(367 * 1440);
  assert.equal(buildData({ A, minuteMap, extra: {} }, { year: 2026, name: 'Sam' }).modelsBy, 'tokens');
  A.models['gpt-6.2-sol'].msgs = 3;
  assert.equal(buildData({ A, minuteMap, extra: {} }, { year: 2026, name: 'Sam' }).modelsBy, 'replies');
});

test('the busiest month counts the hours agents worked side by side once', () => {
  const d = clone(SAMPLE), months = (...hours) => Array.from({ length: 12 }, (_, m) => hours[m] || 0);
  d.lineup = [{ ...d.lineup[0], monthly: months(60, 90) }, { ...d.lineup[1], monthly: months(60) }];
  d.monthly = { '2026-01': { hours: 60 }, '2026-02': { hours: 90 } };
  const { slides } = runPage(renderHtml(d, { locale: 'en' }).html);
  assert.match(slides, /Busiest month: <span[^>]*>February<\/span>, 90 hours/);
  assert.match(slides, /height:66\.7%"><i style="flex:60;[^>]*><\/i><i style="flex:60;/);
});

test('the hours of the months add up to the total, days without prompts and replies included', () => {
  const A = newAgg(), minuteMap = new Uint8Array(367 * 1440);
  const work = (month, day, minutes) => { const at = (new Date(2026, month, day) - new Date(2026, 0, 1)) / 60000; for (let i = 0; i < minutes; i++) minuteMap[at + 600 + i] = 1; };
  work(0, 10, 140); work(1, 10, 63);
  A.days['2026-02-10'] = { prompts: 2, msgs: 2, minutes: 63, tokens: 5, sessions: 1 };
  const d = buildData({ A, minuteMap, extra: {} }, { year: 2026, name: 'Sam' });
  assert.deepEqual([d.monthly['2026-01'], d.monthly['2026-02'].hours, d.monthly['2026-02'].days], [{ days: 0, prompts: 0, tokens: 0, hours: 2.3 }, 1.1, 1]);
});

test('the direction follows the script of the language', () => {
  for (const [lang, dir] of [['ps', 'rtl'], ['ckb', 'rtl'], ['he', 'rtl'], ['az-Arab', 'rtl'], ['ku-Yezi', 'rtl'], ['az', 'ltr'], ['de', 'ltr']]) {
    const { html } = renderHtml(SAMPLE, { locale: { lang, dict: EN, base: EN } });
    assert.ok(html.includes(`<html lang="${lang}" dir="${dir}">`), lang);
    assert.equal(runPage(html).dir, dir, lang);
  }
});

test('month names under the chart differ in every language', () => {
  for (const lang of ['en', 'ru', 'fr', 'de', 'es', 'ar', 'ja', 'pt-BR', 'tr', 'hy', 'fa', 'he-u-ca-hebrew']) {
    const { slides } = runPage(renderHtml(SAMPLE, { locale: { lang, dict: EN, base: EN } }).html);
    const months = slides.match(/<div class="tlm">(.*?)<\/div>/)[1].match(/>[^<]+</g);
    assert.equal(new Set(months).size, 12, `${lang}: ${months.join(' ')}`);
  }
});

test('commands on a right-to-left card keep the slash in front', async () => {
  const card = lang => runPage(renderHtml(SAMPLE, { locale: { lang, dict: EN, base: EN } }).html).card();
  assert.ok((await card('he')).includes('\u200E/frontend-design'));
  assert.ok((await card('en')).includes('/frontend-design'));
});

test('dates are Gregorian in every language, like the counts behind them', () => {
  const { slides } = runPage(renderHtml(SAMPLE, { locale: { lang: 'fa', dict: EN, base: EN } }).html);
  assert.match(slides, /Busiest month: <span[^>]*>مارس</);
});

test('text on slides and on the card has a contrast of at least 4.5:1', () => {
  const tpl = fs.readFileSync(path.join(HERE, '..', 'assets', 'template.html'), 'utf8');
  const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
  const lum = c => { const [r, g, b] = c.map(v => (v /= 255) <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4); return .2126 * r + .7152 * g + .0722 * b; };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + .05) / (y + .05); };
  const mix = (over, under, a) => over.map((v, i) => v * a + under[i] * (1 - a));
  const slides = [...tpl.matchAll(/^  (\w+): +\{bg:'(#\w{6})', fg:'(#\w{6})'/gm)];
  assert.equal(slides.length, 10);
  for (const [, name, bg, fg] of slides) assert.ok(ratio(rgb(bg), rgb(fg)) >= 4.5, `slide ${name}: ${ratio(rgb(bg), rgb(fg)).toFixed(2)}`);
  // large text in an accent color: WCAG asks for 3:1 from 24 px
  for (const [bg, fg] of [['violet', '#C8F43A'], ['ink', '#FFC53D'], ['night', '#FF7AB8']]) assert.ok(ratio(rgb(slides.find(s => s[1] === bg)[2]), rgb(fg)) >= 3, `${bg} accent`);
  // a wrong quiz answer stays readable: a darker button, not a faded one
  const [, shade] = tpl.match(/\.opt\.wrong\{background:rgba\(22,20,18,([.\d]+)\)/), violet = slides.find(s => s[1] === 'violet');
  assert.ok(ratio(mix(rgb('#161412'), rgb(violet[2]), +shade), rgb(violet[3])) >= 4.5);
  assert.ok(!/\.opt\.wrong\{[^}]*opacity/.test(tpl));
  const themes = vm.runInNewContext(tpl.match(/const THEMES = (\[\s+\{ key:[\s\S]*?\]);/)[1]);
  assert.equal(themes.length, 4);
  for (const z of themes) {
    const tile = mix(rgb(z.tile || z.fg), rgb(z.bg), .14);
    for (const [what, a, b] of [['text', z.bg, z.fg], ['panel', z.panel, z.pfg]]) assert.ok(ratio(rgb(a), rgb(b)) >= 4.5, `card ${z.key} ${what}`);
    assert.ok(ratio(tile, rgb(z.fg)) >= 4.5, `card ${z.key} tile: ${ratio(tile, rgb(z.fg)).toFixed(2)}`);
  }
});

test('plugin skills are shown without the plugin name, unless two would get the same one', async () => {
  const d = clone(SAMPLE);
  d.skills = [{ name: 'bb-global-skills:cross-review', count: 9 }, { name: 'a:deploy', count: 5 }, { name: 'deploy', count: 3 }];
  const page = runPage(renderHtml(d, { locale: 'en' }).html);
  assert.ok(!page.slides.includes('bb-global-skills'));
  assert.match(page.slides, /\/cross-review/); assert.match(page.slides, /\/a:deploy/); assert.match(page.slides, />\/deploy</);
  const texts = await page.card();
  for (const s of ['/cross-review', '/a:deploy', '/deploy']) assert.ok(texts.includes(s), texts.join(' | '));
});

// the numbers a viewer can add up or compare must agree, in the sample (the site's demo) and in ?demo=1
test('the example data is consistent', () => {
  const html = renderHtml(SAMPLE, { locale: 'en' }).html;
  const tpl = html.slice(html.indexOf('function makeDemo()'), html.indexOf('/* ============================== data and locale'));
  for (const [name, d] of [['sample', SAMPLE], ['demo', clone(vm.runInNewContext(`${tpl}; makeDemo()`, {}))]]) {
    const sum = xs => xs.reduce((a, b) => a + b, 0);
    const days = Object.keys(d.heat).sort();
    assert.equal(days.length, d.totals.activeDays, `${name}: active days`);
    let run = 0, best = 0, end = null;
    for (let t = Date.UTC(d.year, 0, 1); t <= Date.UTC(d.year, 11, 31); t += 864e5) {
      const k = new Date(t).toISOString().slice(0, 10);
      run = d.heat[k] ? run + 1 : 0;
      if (run > best) { best = run; end = k; }
    }
    assert.deepEqual([best, end], [d.totals.longestStreak, d.totals.streakEnd], `${name}: streak`);
    assert.equal(sum(Object.values(d.heat)), d.totals.prompts, `${name}: calendar prompts`);
    assert.equal(sum(d.weekdays), d.totals.prompts, `${name}: weekday prompts`);
    assert.equal(sum(d.clock.hours), d.totals.prompts, `${name}: clock prompts`);
    assert.equal(d.heat[d.biggestDay.date], d.biggestDay.prompts, `${name}: biggest day`);
    assert.equal(Math.max(...Object.values(d.heat)), d.biggestDay.prompts);
    // personality, traits and rhythm: what the real builder makes of the example's own counters
    const A = newAgg();
    Object.assign(A, { prompts: d.totals.prompts, hours: d.clock.hours, subagentsSpawned: d.totals.subagents, gitCommits: d.totals.commits,
      please: d.receipts.please, thanks: d.receipts.thanks, slashPrompts: sum(d.slash.map(s => s.count)),
      tools: Object.fromEntries(d.tools.map(t => [t.name, t.count])),
      days: Object.fromEntries(Object.entries(d.heat).map(([k, prompts]) => [k, { prompts, msgs: prompts, minutes: 0, tokens: 0, sessions: 1 }])) });
    const cases = d.useCases.flatMap(u => Array(Math.round(u.share * d.totals.codeSessions)).fill(u.key));
    A.sessions = Array.from({ length: d.totals.codeSessions }, (_, i) => ({ prompts: 1, activeMin: d.totals.medianSessionMin,
      project: `p${i % d.totals.projects}`, cat: cases[i] || 'other', start: Date.UTC(d.year, 0, 6) }));
    const built = buildData({ A, minuteMap: new Uint8Array(367 * 1440), extra: {} }, { year: d.year, name: d.name });
    const percents = traits => traits.map(t => [t.key, Math.round(t.value * 100)]);
    assert.deepEqual(percents(d.personality.traits), percents(built.personality.traits), `${name}: traits`);
    assert.deepEqual([d.personality.key, d.personality.runnerUp, d.personality.code], [built.personality.key, built.personality.runnerUp, built.personality.code], `${name}: personality`);
    assert.deepEqual([d.clock.peakHour, d.clock.labelKey], [built.clock.peakHour, built.clock.labelKey], `${name}: rhythm`);
    assert.equal(sum(d.tools.map(t => t.count)), d.totals.toolCalls, `${name}: tool calls`);
    assert.equal(d.tools.find(t => t.name === 'Agent').count, d.totals.subagents, `${name}: subagent calls`);
    // "since then" shares: the launcher's hours over the clock hours from its first day, the month it starts in pro rata.
    // Agents overlap only once launchers run them side by side, so the hours before the first launcher count in full
    const agentHours = sum(d.lineup.map(a => a.hours));
    const hoursFrom = date => { const [, month, day] = date.split('-').map(Number), inMonth = new Date(Date.UTC(d.year, month, 0)).getUTCDate();
      return sum(d.lineup.map(a => sum(a.monthly.slice(month)) + a.monthly[month - 1] * (inMonth - day + 1) / inMonth)); };
    const before = agentHours - hoursFrom(d.launchers.map(l => l.firstDay).sort()[0]);
    const overlap = (d.totals.activeHours - before) / (agentHours - before);
    for (const l of d.launchers) {
      assert.equal(Math.round(l.shareSince * 100), Math.round(l.hours / (hoursFrom(l.firstDay) * overlap) * 100), `${name}: ${l.id} share since`);
      assert.equal(sum(l.agents.map(a => a.hours)), l.hours, `${name}: ${l.id} agents`);
    }
    assert.equal(sum(d.lineup.map(a => a.prompts)), d.totals.prompts, `${name}: agents' prompts`);
    assert.equal(sum(d.where.map(w => w.prompts)), d.totals.prompts, `${name}: where prompts`);
    assert.equal(sum(d.lineup.map(a => a.hours)), sum(d.where.map(w => w.hours)), `${name}: hours`);
    const clock = Array.from({ length: 12 }, (_, m) => d.monthly[`${d.year}-${String(m + 1).padStart(2, '0')}`].hours);
    assert.equal(sum(clock), d.totals.activeHours, `${name}: clock hours by month`);
    clock.forEach((h, m) => assert.ok(h <= sum(d.lineup.map(a => a.monthly[m])), `${name}: clock hours of month ${m + 1}`));
    assert.equal(sum(d.lineup.map(a => a.usd)), d.value.usd, `${name}: value`);
    assert.equal(sum(d.lineup.map(a => a.tokens)), d.totals.tokens, `${name}: tokens`);
    for (const a of d.lineup) {
      assert.equal(sum(a.monthly), a.hours, `${name}: ${a.id} months`);
      assert.equal(sum(Object.values(a.via)), a.hours, `${name}: ${a.id} via`);
      const used = a.monthly.map((h, m) => (h ? m + 1 : 0)).filter(Boolean);
      assert.deepEqual([used[0], used.at(-1)], [+a.firstDay.slice(5, 7), +a.lastDay.slice(5, 7)], `${name}: ${a.id} first and last month`);
    }
    assert.ok(d.useCases.every(u => u.key !== 'other'), `${name}: as many genres as circles`);
    assert.ok(!d.projects.some(p => p.name.length > 30));
  }
});
