#!/usr/bin/env node
// Checks a translated dictionary against locales/en.json.
//   node scripts/check-locale.mjs ~/agents-wrapped/locales/ja.json      (language = file name)
//   node scripts/check-locale.mjs ja                                     (finds it like the page does)
//   node scripts/check-locale.mjs my-file.json --lang pt-BR
// Prints the problems and exits with 1 if there are any.
import fs from 'node:fs';
import path from 'node:path';
import { checkLocale, loadLocale, normalizeLang } from './lib/i18n.mjs';

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf('--' + n); return i === -1 ? d : argv[i + 1]; };
const target = argv.find((a, i) => !a.startsWith('--') && !(i > 0 && argv[i - 1].startsWith('--')));
if (!target) { console.error('usage: check-locale.mjs <file.json | language code> [--lang code] [--user-dir dir]'); process.exit(2); }

let dict, lang, file;
if (target.endsWith('.json') || fs.existsSync(target)) {
  file = path.resolve(target);
  lang = arg('lang', path.basename(file, '.json'));
  try { dict = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { console.error(`${file}: cannot read JSON: ${e.message}`); process.exit(1); }
} else {
  const loc = loadLocale(target, arg('user-dir') ? { userDir: arg('user-dir') } : undefined);
  if (loc.fallback) { console.error(`no dictionary for "${target}" (looked in the user dir and locales/); the page would fall back to English`); process.exit(1); }
  ({ dict, file } = loc); lang = arg('lang', loc.lang);
}

const problems = checkLocale(dict, lang);
const tag = normalizeLang(lang) || lang;
if (!problems.length) { console.log(`${file}: OK (${tag})`); process.exit(0); }
console.log(`${file}: ${problems.length} problem(s) for ${tag}`);
for (const p of problems) console.log('  - ' + p);
process.exit(1);
