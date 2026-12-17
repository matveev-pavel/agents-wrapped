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

// Runs the page script against a fake DOM and returns the slide ids and the slides' HTML.
function runPage(html, search = '') {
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
  const document = {
    documentElement, title: '', hidden: false,
    getElementById: byId, querySelector: s => byId(s.replace(/^#/, '')), querySelectorAll: () => [],
    addEventListener() {}, createElement: () => mk(), fonts: { load: async () => [], ready: Promise.resolve() },
  };
  const ctx = {
    document, location: { search }, URLSearchParams, Intl, Math, Date, JSON, Promise, Object, Array, String, Number, Set, Map, RegExp,
    getComputedStyle: () => ({ getPropertyValue: () => '', animationDelay: '0s' }),
    requestAnimationFrame: () => 0, performance: { now: () => 0 }, setTimeout: () => 0, setInterval: () => 0, clearInterval() {}, clearTimeout() {},
    navigator: {}, console,
  };
  ctx.window = ctx;
  vm.runInNewContext(code, ctx, { filename: 'template.html' });
  return { ids: ctx.wrapped.ids, slides: byId('slides').innerHTML, title: document.title, lang: documentElement.lang, dir: documentElement.dir, brandline: byId('brandline').textContent };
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
      assert.match(page.slides, /agents-wrapped · matveev\.ai\/wrapped/);
      if (lang === 'en') assert.ok(!/[\u0400-\u04FF]/.test(page.slides + page.title + page.brandline), 'no Cyrillic in the English page');
      if (lang === 'ru') {
        const enOnly = allStrings(EN).filter(s => s.length >= 12 && !allStrings(RU).includes(s)).map(s => s.split(/\{\w+\}/).sort((a, b) => b.length - a.length)[0]).filter(s => s.trim().length >= 10);
        const leaked = enOnly.filter(s => page.slides.includes(s.replace(/&/g, '&amp;').replace(/'/g, '&#39;').replace(/"/g, '&quot;')));
        assert.deepEqual(leaked, [], 'no English strings in the Russian page');
        assert.match(page.slides, /твоими агентами/);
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
  d.chat = { conversations: 3, messages: 40, longest: { name: 'Secret chat title', messages: 20 } };
  const { html } = renderHtml(d, { locale: 'en' });
  for (const s of ['a-very-long-project-name', 'mobile-app', 'set up a small blog', 'Secret chat title']) assert.ok(!html.includes(s), s);
  const page = runPage(html);
  assert.ok(!page.ids.includes('first'));
  assert.match(page.slides, /Project 1/);
  assert.match(page.slides, /Your longest chat went 20 messages deep/);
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
