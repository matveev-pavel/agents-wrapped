// Renders a Wrapped page: data JSON + locale dictionary embedded into assets/template.html (one self-contained HTML file).
//
//   render(data, outDir, slug, { locale })   → { jsonPath, htmlPath, lang, fallback }
//   renderHtml(data, { locale })             → HTML string
//
// `locale` is a code ('ja', 'pt-BR'; looked up by loadLocale in ~/agents-wrapped/locales, then locales/) or an object
// returned by loadLocale(). Default: data.lang, else English.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, loadLocale, isRtl, pageDict } from './i18n.mjs';
import { ARCHETYPES, CLOCK_LABELS, TRAIT_LABELS } from './build.mjs';
import { LEGACY_CATEGORY_KEYS } from './common.mjs';

const TEMPLATE = path.join(ROOT, 'assets', 'template.html');
const SONG = path.join(ROOT, 'assets', 'soundtrack.json'); // the music, its cues and its license; it is part of the page
const invert = o => Object.fromEntries(Object.entries(o).map(([k, v]) => [v, k]));

// Old JSON (written before locales: English names instead of keys, D.bbInfo instead of D.where/D.launchers) → new shape.
export function upgradeLegacy(data) {
  const d = JSON.parse(JSON.stringify(data || {}));
  for (const u of d.useCases || []) if (!u.key) u.key = LEGACY_CATEGORY_KEYS[u.name] || 'other';
  if (d.clock && !d.clock.labelKey && d.clock.label) d.clock.labelKey = invert(CLOCK_LABELS)[d.clock.label] || null;
  const p = d.personality;
  if (p) {
    const byName = Object.fromEntries(ARCHETYPES.map(a => [a.legacy, a.key]));
    if (p.runnerUp && byName[p.runnerUp]) p.runnerUp = byName[p.runnerUp];
    const traitKey = invert(TRAIT_LABELS);
    for (const t of p.traits || []) if (!t.key && t.label) t.key = traitKey[t.label] || null;
    if (!p.code && p.legend) p.code = p.legend.map(l => l.letter).join('');
  }
  if (d.value && typeof d.value.benchmark === 'string' && !d.value.benchmark.startsWith('anthropic')) d.value.benchmark = 'anthropic-claude-code';
  if (d.lineup?.length > 1) { d.sourceId ||= 'all'; if (d.brand === 'ИИ' || d.brand === 'AI') d.brand = null; }
  for (const a of d.lineup || []) {
    if (!a.via && a.bbHours != null) a.via = { direct: Math.max(0, (a.hours || 0) - a.bbHours), bb: a.bbHours };
  }
  const B = d.bbInfo;
  if (B && !d.launchers) {
    d.launchers = [{
      id: 'bb', label: 'bb', firstDay: B.firstDay, lastDay: B.lastDay || d.coverage?.lastDay || null, hours: B.hours, prompts: B.prompts, tokens: B.tokens, usd: B.usd,
      topModel: B.topModel, shareSince: B.shareSince,
      agents: (B.providers || []).map(x => ({ id: x.id || x.name, product: x.name, hours: x.hours })),
      stats: { threads: B.threads, childThreads: B.childThreads, interThreadMessages: B.interThreadMessages },
    }];
  }
  if (!d.where && d.lineup?.some(a => a.via)) {
    const sum = {};
    for (const a of d.lineup) for (const [v, h] of Object.entries(a.via || {})) sum[v] = (sum[v] || 0) + h;
    const total = Object.values(sum).reduce((a, b) => a + b, 0) || 1;
    d.where = Object.entries(sum).map(([via, hours]) => ({ via, label: via === 'direct' ? null : (d.launchers || []).find(l => l.id === via)?.label || via, hours, share: hours / total }));
  }
  delete d.bbInfo;
  if (d.totals?.unpricedTokens && !d.unpriced) d.unpriced = { tokens: d.totals.unpricedTokens, models: [] };
  return d;
}

// Private mode: nothing that names the user's work goes into the page, whatever the caller passed.
export function stripPrivate(d) {
  if (!d.private) return d;
  d.firstPrompt = null;
  for (const p of [...(d.projects || []), ...(d.allProjects || [])]) p.name = null;
  if (d.longestSession) d.longestSession.project = null;
  if (d.chat?.longest) delete d.chat.longest.name;
  d.extra = {};
  return d;
}

const json = v => JSON.stringify(v).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

export function renderHtml(data, { locale } = {}) {
  const loc = !locale ? loadLocale(data?.lang || 'en') : typeof locale === 'string' ? loadLocale(locale) : locale;
  const d = stripPrivate(upgradeLegacy(data));
  const lang = loc.lang || 'en';
  const payload = { lang, rtl: isRtl(lang), dict: loc.base ? pageDict(loc.dict, loc.base) : loc.dict, base: loc.dict === loc.base ? {} : loc.base };
  const tpl = fs.readFileSync(TEMPLATE, 'utf8');
  const html = tpl
    .replace('<html lang="en" dir="ltr">', `<html lang="${lang.replace(/[^A-Za-z0-9-]/g, '')}" dir="${isRtl(lang) ? 'rtl' : 'ltr'}">`)
    // one pass over the template: text inside the inserted data can never be taken for the other marker
    .replace(/\/\*__WRAPPED_(DATA|LOCALE|SONG)__\*\/null/g, (_, k) => k === 'DATA' ? json(d) : k === 'LOCALE' ? json(payload) : fs.readFileSync(SONG, 'utf8').trim());
  return { html, lang, fallback: !!loc.fallback };
}

export function render(data, outDir, slug, { locale } = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const jsonPath = path.join(outDir, `${slug}.json`);
  fs.writeFileSync(jsonPath, JSON.stringify(data?.private ? stripPrivate(JSON.parse(JSON.stringify(data))) : data, null, 2));
  const { html, lang, fallback } = renderHtml(data, { locale });
  const htmlPath = path.join(outDir, `${slug}.html`);
  fs.writeFileSync(htmlPath, html);
  return { jsonPath, htmlPath, lang, fallback };
}
