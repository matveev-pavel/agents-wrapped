// Locale dictionaries for the Wrapped page.
//
// A dictionary is nested JSON (locales/en.json is the reference). Leaves are strings with {placeholders};
// a leaf may also be a plural object keyed by Intl.PluralRules categories ({ "one": "{n} hour", "other": "{n} hours" }),
// picked by the {n} parameter. Numbers, dates and times are formatted on the page with Intl, never in the strings.
//
// Global placeholders work in every string, so a translation may use whichever form its grammar needs:
//   {year} {name} {product} {brand} (nominative: "Claude Code" / "your agents"),
//   {withBrand} ("with Claude Code" / "with your agents"), {brandGen} (genitive/possessive form, see brand.* keys).
// Every other placeholder must be kept exactly as in en.json.
//
//   loadLocale('pt-BR', { userDir })  → { lang, dict, base, file, fallback }
//   listLocales({ userDir })          → [{ lang, file, user }]
//   checkLocale(dict, lang)           → ['problem', …] (empty = ready to use)
//   pageDict(dict, base)              → dict without the strings an older version left behind
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const BUILTIN_DIR = path.join(ROOT, 'locales');
export const DEFAULT_USER_DIR = path.join(os.homedir(), 'agents-wrapped', 'locales');
export const BASE_LANG = 'en';
const RTL_SCRIPTS = ['Arab', 'Hebr', 'Syrc', 'Thaa', 'Nkoo', 'Adlm', 'Rohg', 'Yezi', 'Mand', 'Samr']; // for a Node without Intl text info
const PLURAL_KEYS = ['zero', 'one', 'two', 'few', 'many', 'other'];
export const GLOBAL_PLACEHOLDERS = ['year', 'name', 'product', 'brand', 'withBrand', 'brandGen'];

// By the script the language is written in: ar, he, fa, ur, but also ps, ckb, ug, dv; "az-Arab" yes, "az" no.
export function isRtl(lang) {
  try {
    const locale = new Intl.Locale(normalizeLang(lang) || BASE_LANG);
    const direction = (locale.getTextInfo?.() || locale.textInfo)?.direction;
    return direction ? direction === 'rtl' : RTL_SCRIPTS.includes(locale.maximize().script);
  } catch { return false; }
}

// BCP 47 tag as Intl understands it ('pt_br' → 'pt-BR'); null if Intl rejects it.
export function normalizeLang(lang) {
  if (!lang) return null;
  try { return Intl.getCanonicalLocales(String(lang).trim().replace(/_/g, '-'))[0] || null; } catch { return null; }
}

function readDict(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// Finds the dictionary for `lang`: <userDir>/<lang>.json, then locales/<lang>.json, then the same for the base
// language (pt-BR → pt), else English with fallback: true. `base` is always the English dictionary (missing keys
// fall back to it on the page).
export function loadLocale(lang, { userDir = DEFAULT_USER_DIR } = {}) {
  const base = readDict(path.join(BUILTIN_DIR, `${BASE_LANG}.json`));
  const tag = normalizeLang(lang) || BASE_LANG;
  const candidates = [tag];
  const primary = tag.split('-')[0];
  if (primary !== tag) candidates.push(primary);
  for (const code of candidates) {
    for (const dir of [userDir, BUILTIN_DIR].filter(Boolean)) {
      // exact file name first, then case-insensitive match (pt-br.json, PT-BR.json)
      let file = path.join(dir, `${code}.json`);
      if (!fs.existsSync(file) && fs.existsSync(dir)) {
        const hit = fs.readdirSync(dir).find(f => f.toLowerCase() === `${code.toLowerCase()}.json`);
        if (hit) file = path.join(dir, hit);
      }
      if (fs.existsSync(file)) return { lang: tag, dict: readDict(file), base, file, fallback: false };
    }
  }
  return { lang: BASE_LANG, requested: tag, dict: base, base, file: path.join(BUILTIN_DIR, `${BASE_LANG}.json`), fallback: tag.split('-')[0] !== BASE_LANG };
}

export function listLocales({ userDir = DEFAULT_USER_DIR } = {}) {
  const seen = new Map();
  for (const [dir, user] of [[BUILTIN_DIR, false], [userDir, true]]) {
    if (!dir || !fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      const lang = normalizeLang(f.slice(0, -5));
      if (lang) seen.set(lang, { lang, file: path.join(dir, f), user }); // a user file overrides the built-in one
    }
  }
  return [...seen.values()].sort((a, b) => a.lang.localeCompare(b.lang));
}

const isPlural = v => v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length > 0
  && Object.keys(v).every(k => PLURAL_KEYS.includes(k)) && Object.values(v).every(x => typeof x === 'string');

// Flattens a dictionary to { 'a.b.c': string | pluralObject }.
export function flatten(dict, prefix = '', out = {}) {
  for (const [k, v] of Object.entries(dict || {})) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string' || isPlural(v)) out[key] = v;
    else if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, key, out);
    else out[key] = v; // wrong type: reported by checkLocale
  }
  return out;
}

const placeholders = s => new Set([...String(s).matchAll(/\{(\w+)\}/g)].map(m => m[1]));
const leafPlaceholders = v => typeof v === 'string' ? placeholders(v)
  : new Set(Object.values(v).flatMap(x => [...placeholders(x)]));
const sameSet = (a, b) => a.size === b.size && [...a].every(x => b.has(x));

// The dictionary the page gets: a string made for an older version may use a {placeholder} the page no longer fills,
// so it is left out and the English one is shown. Returns `dict` itself when there is nothing to leave out.
export function pageDict(dict, base) {
  const ref = flatten(base), stale = new Set();
  for (const [key, v] of Object.entries(flatten(dict))) {
    if (!(key in ref) || !(typeof v === 'string' || isPlural(v))) continue;
    const known = leafPlaceholders(ref[key]);
    if ([...leafPlaceholders(v)].some(x => !known.has(x) && !GLOBAL_PLACEHOLDERS.includes(x))) stale.add(key);
  }
  if (!stale.size) return dict;
  const copy = (o, prefix) => Object.fromEntries(Object.entries(o).filter(([k]) => !stale.has(prefix + k))
    .map(([k, v]) => [k, v && typeof v === 'object' && !Array.isArray(v) && !isPlural(v) ? copy(v, `${prefix}${k}.`) : v]));
  return copy(dict, '');
}

function exampleFor(lang, cat) {
  try { const pr = new Intl.PluralRules(lang); const xs = []; for (let n = 0; n < 200 && xs.length < 3; n++) if (pr.select(n) === cat) xs.push(n); return xs.join(', ') || '…'; } catch { return '…'; }
}

// Returns a list of human-readable problems (English) for a translated dictionary.
export function checkLocale(dict, lang, { reference } = {}) {
  const problems = [];
  const tag = normalizeLang(lang);
  if (!tag) problems.push(`"${lang}" is not a valid BCP 47 language tag`);
  const ref = flatten(reference || readDict(path.join(BUILTIN_DIR, `${BASE_LANG}.json`)));
  const got = flatten(dict);
  let cats = ['one', 'other'];
  try { cats = new Intl.PluralRules(tag || BASE_LANG).resolvedOptions().pluralCategories; } catch {}
  for (const [key, refVal] of Object.entries(ref)) {
    if (!(key in got)) { problems.push(`missing key: ${key}`); continue; }
    const v = got[key];
    if (typeof v !== 'string' && !isPlural(v)) { problems.push(`${key}: must be a string or a plural object {${cats.join(', ')}}`); continue; }
    if (typeof refVal === 'string' && typeof v !== 'string') { problems.push(`${key}: must be a plain string, not a plural object`); continue; }
    if (typeof refVal !== 'string' && typeof v === 'string') { problems.push(`${key}: must be a plural object with ${cats.join(', ')}`); continue; }
    if (typeof v === 'string') { if (!v.trim()) problems.push(`${key}: empty string`); }
    else {
      for (const c of cats) if (!(c in v)) problems.push(`${key}: missing plural form "${c}" (needed for ${tag || lang})`);
      for (const [c, s] of Object.entries(v)) if (!s.trim()) problems.push(`${key}.${c}: empty string`);
    }
    const local = set => new Set([...set].filter(x => !GLOBAL_PLACEHOLDERS.includes(x)));
    const want = local(leafPlaceholders(refVal)), have = local(leafPlaceholders(v));
    if (!sameSet(want, have)) {
      const miss = [...want].filter(x => !have.has(x)), extra = [...have].filter(x => !want.has(x));
      problems.push(`${key}: placeholders differ from en.json${miss.length ? ` (missing {${miss.join('}, {')}})` : ''}${extra.length ? ` (unknown {${extra.join('}, {')}})` : ''}`);
    } else if (typeof v !== 'string') {
      // Each form must keep the placeholders its reference form has. "one" may drop {n} only in languages where
      // "one" means exactly 1 (in Russian it also covers 21, 31…, in French 0).
      let oneIsOnlyOne = true;
      try { const pr = new Intl.PluralRules(tag || BASE_LANG); oneIsOnlyOne = ![0, 21, 31, 101, 1001].some(n => pr.select(n) === 'one'); } catch {}
      for (const [c, s] of Object.entries(v)) {
        const unknown = [...placeholders(s)].filter(x => !want.has(x) && !GLOBAL_PLACEHOLDERS.includes(x));
        if (unknown.length) problems.push(`${key}.${c}: unknown placeholder {${unknown.join('}, {')}}`);
        const refForm = (c === 'one' && oneIsOnlyOne && typeof refVal === 'object' && refVal.one != null) ? refVal.one
          : (typeof refVal === 'object' ? (refVal.other ?? Object.values(refVal).at(-1)) : refVal);
        const need = local(placeholders(String(refForm)));
        const lost = [...need].filter(x => !placeholders(s).has(x));
        if (lost.length) problems.push(`${key}.${c}: lost placeholder {${lost.join('}, {')}} (this form is used for numbers like ${exampleFor(tag || BASE_LANG, c)})`);
      }
    }
  }
  for (const key of Object.keys(got)) if (!(key in ref)) problems.push(`extra key (not in en.json): ${key}`);
  return problems;
}
