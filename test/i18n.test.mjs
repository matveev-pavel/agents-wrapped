process.env.TZ = 'Europe/Berlin'; // fixtures were written in this time zone; day and year boundaries depend on it
// Locale dictionaries: en and ru are complete; checkLocale catches broken translations; loadLocale finds files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { BUILTIN_DIR, ROOT, checkLocale, flatten, listLocales, loadLocale, normalizeLang } from '../scripts/lib/i18n.mjs';

const read = lang => JSON.parse(fs.readFileSync(path.join(BUILTIN_DIR, `${lang}.json`), 'utf8'));
const clone = o => JSON.parse(JSON.stringify(o));
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wrapped-locales-'));

test('en.json and ru.json are complete', () => {
  assert.deepEqual(checkLocale(read('en'), 'en'), []);
  assert.deepEqual(checkLocale(read('ru'), 'ru'), []);
});

test('ru.json is really Russian and en.json has no Cyrillic', () => {
  const en = flatten(read('en')), ru = flatten(read('ru'));
  const texts = v => typeof v === 'string' ? [v] : Object.values(v);
  for (const [k, v] of Object.entries(en)) for (const s of texts(v)) assert.ok(!/[\u0400-\u04FF]/.test(s), `en ${k}: ${s}`);
  // Russian strings that are allowed to equal English (names, symbols, pure placeholders)
  const same = Object.keys(ru).filter(k => JSON.stringify(ru[k]) === JSON.stringify(en[k]));
  const allowed = /^(common\.(lessThan|range|listSep|period)|brand\.gen|cover\.titleBottom|tool\.(Bash|Read|Edit|Write)|persona\.code\.[A-Z]\.word)$/;
  assert.deepEqual(same.filter(k => !allowed.test(k)), []);
});

test('checkLocale reports missing and extra keys, placeholders, plural forms, empty strings', () => {
  const ru = read('ru');
  const broken = clone(ru);
  delete broken.ui.save;                                   // missing key
  broken.ui.extra = 'лишний';                              // extra key
  broken.crew.title = '{agent} — главный';                 // lost {share}
  broken.first.project = 'Проект {projekt}.';               // wrong placeholder name
  delete broken.count.hour.few;                            // ru needs few
  broken.quiz.right = '   ';                               // empty
  broken.days.title = 'не plural';                         // plural → string
  const p = checkLocale(broken, 'ru');
  const has = re => assert.ok(p.some(x => re.test(x)), `expected ${re} in:\n${p.join('\n')}`);
  has(/missing key: ui\.save/);
  has(/extra key .*ui\.extra/);
  has(/crew\.title: placeholders differ.*missing \{share\}/);
  has(/first\.project: placeholders differ/);
  has(/count\.hour: missing plural form "few"/);
  has(/quiz\.right: empty string/);
  has(/days\.title: must be a plural object/);
});

test('checkLocale: global placeholders may be swapped for grammar, plural categories follow the language', () => {
  const en = read('en');
  const ok = clone(en);
  ok.intro.title = 'Great year {withBrand}.';              // {brandGen} → {withBrand}: allowed (both global)
  assert.deepEqual(checkLocale(ok, 'en'), []);
  // a Japanese dictionary needs only "other"; Arabic needs zero/one/two/few/many/other
  const ja = clone(en);
  const onlyOther = o => { for (const [k, v] of Object.entries(o)) if (v && typeof v === 'object') { if (Object.keys(v).every(c => ['zero', 'one', 'two', 'few', 'many', 'other'].includes(c))) o[k] = { other: v.other }; else onlyOther(v); } };
  onlyOther(ja);
  assert.deepEqual(checkLocale(ja, 'ja'), []);
  const ar = checkLocale(clone(en), 'ar');
  assert.ok(ar.some(x => /missing plural form "zero"/.test(x)) && ar.some(x => /missing plural form "two"/.test(x)));
  assert.ok(checkLocale(en, 'not a tag!').some(x => /not a valid BCP 47/.test(x)));
});

test('loadLocale: user dir first, then built-in, then base language, else English with fallback', () => {
  const dir = tmpDir();
  const pt = clone(read('en')); pt.ui.save = 'Salvar imagem';
  fs.writeFileSync(path.join(dir, 'pt.json'), JSON.stringify(pt));
  const ruUser = clone(read('ru')); ruUser.ui.save = 'Сохранить';
  fs.writeFileSync(path.join(dir, 'ru.json'), JSON.stringify(ruUser));

  const a = loadLocale('pt-BR', { userDir: dir });
  assert.equal(a.lang, 'pt-BR'); assert.equal(a.fallback, false); assert.equal(a.dict.ui.save, 'Salvar imagem');
  assert.equal(loadLocale('ru', { userDir: dir }).dict.ui.save, 'Сохранить');              // user file overrides built-in
  assert.equal(loadLocale('ru', { userDir: tmpDir() }).dict.ui.save, 'Скачать');           // built-in
  assert.equal(loadLocale('ru_RU', { userDir: tmpDir() }).lang, 'ru-RU');
  const x = loadLocale('xx', { userDir: dir });
  assert.equal(x.lang, 'en'); assert.equal(x.fallback, true); assert.equal(x.requested, 'xx');
  assert.equal(loadLocale('en').fallback, false);
  assert.ok(x.base && x.base.ui.save);

  const list = listLocales({ userDir: dir });
  assert.deepEqual(list.map(l => l.lang), ['en', 'pt', 'ru']);
  assert.equal(list.find(l => l.lang === 'ru').user, true);
  assert.equal(normalizeLang('zh_hant_tw'), 'zh-Hant-TW');
});

test('check-locale.mjs exits 1 with problems and 0 when clean', () => {
  const script = path.join(ROOT, 'scripts', 'check-locale.mjs');
  assert.match(execFileSync(process.execPath, [script, 'ru']).toString(), /OK \(ru\)/);
  const dir = tmpDir();
  const bad = clone(read('ru')); delete bad.ui.save;
  const file = path.join(dir, 'ru.json'); fs.writeFileSync(file, JSON.stringify(bad));
  let code = 0, out = '';
  try { execFileSync(process.execPath, [script, file]); } catch (e) { code = e.status; out = e.stdout.toString(); }
  assert.equal(code, 1); assert.match(out, /missing key: ui\.save/);
  try { execFileSync(process.execPath, [script, 'xx'], { stdio: 'pipe' }); code = 0; } catch (e) { code = e.status; }
  assert.equal(code, 1);
});
