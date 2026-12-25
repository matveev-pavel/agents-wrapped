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

const TEMPLATE = path.join(ROOT, 'assets', 'template.html');
const SONG = path.join(ROOT, 'assets', 'soundtrack.json'); // the music, its cues and its license; it is part of the page

// Private mode: nothing that names the user's work goes into the page, whatever the caller passed.
export function stripPrivate(d) {
  if (!d.private) return d;
  d.firstPrompt = null;
  for (const p of [...(d.projects || []), ...(d.allProjects || [])]) p.name = null;
  if (d.chat?.longest) delete d.chat.longest.name;
  d.extra = {};
  return d;
}

const json = v => JSON.stringify(v).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

export function renderHtml(data, { locale } = {}) {
  const loc = !locale ? loadLocale(data?.lang || 'en') : typeof locale === 'string' ? loadLocale(locale) : locale;
  const d = stripPrivate(JSON.parse(JSON.stringify(data || {})));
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
