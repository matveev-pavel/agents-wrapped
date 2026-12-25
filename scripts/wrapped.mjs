#!/usr/bin/env node
// agents-wrapped: your year with AI coding agents, told like Spotify Wrapped.
// Reads the local history of every agent and launcher on this computer (read-only, nothing is uploaded)
// and writes one self-contained HTML carousel.
//
//   node scripts/wrapped.mjs [--year 2026] [--name Alex] [--lang ru] [--only claude,codex] [--out <dir>]
//                            [--per-agent] [--private] [--no-credit] [--no-open] [--chat <claude.ai export>]
//   node scripts/wrapped.mjs --check-locale <lang|file>     validate a translation
//   node scripts/wrapped.mjs --list                          which agents and launchers have data here
//
// Progress goes to stderr; the last stdout line is the path of the page.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeContext, runCollector, collectorIds, summarizePart } from './lib/ctx.mjs';
import { buildData, dropRecorded, mergeResults } from './lib/build.mjs';
import { dataDays } from './lib/agg.mjs';
import { pricesMeta } from './lib/prices.mjs';
import { render } from './lib/render.mjs';
import { loadLocale, checkLocale } from './lib/i18n.mjs';
import { writeIndex } from './lib/summary.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const flag = n => argv.includes('--' + n);
const arg = (n, d) => { const i = argv.indexOf('--' + n); return i === -1 || !argv[i + 1] || argv[i + 1].startsWith('--') ? d : argv[i + 1]; };
const log = (...a) => process.stderr.write(a.join(' ') + '\n');
const CREDIT = 'agents-wrapped · matveev.ai/wrapped';
export const USER_DIR = path.join(os.homedir(), 'agents-wrapped');

// ---------- options ----------
const now = new Date();
// In January people want last year's recap, not five days of the new one.
const YEAR = Number(arg('year', now.getMonth() === 0 ? now.getFullYear() - 1 : now.getFullYear()));
const LANG = String(arg('lang', process.env.AGENTS_WRAPPED_LANG || (Intl.DateTimeFormat().resolvedOptions().locale || 'en'))).replace('_', '-');
const OUT = path.resolve(arg('out', path.join(USER_DIR, String(YEAR))));
const ONLY = arg('only', null)?.split(',').map(s => s.trim()).filter(Boolean) || null;
const PRIVATE = flag('private');
const HOME = arg('home', undefined); // tests / demos: read a fixture home instead of the real one

if (flag('check-locale')) {
  const target = arg('check-locale');
  const file = target && fs.existsSync(target) ? path.resolve(target) : null;
  const lang = file ? path.basename(file, '.json') : target;
  const loc = file ? { lang, dict: JSON.parse(fs.readFileSync(file, 'utf8')) } : loadLocale(lang, { userDir: path.join(USER_DIR, 'locales') });
  const problems = checkLocale(loc.dict, lang);
  if (loc.fallback) { log(`No translation for "${lang}" yet (looked in ${path.join(USER_DIR, 'locales')} and ${path.join(ROOT, 'locales')}).`); process.exit(1); }
  if (problems.length) { for (const p of problems) log('  ' + p); log(`${problems.length} problem(s) in ${lang}.`); process.exit(1); }
  log(`${lang}: OK`); process.exit(0);
}

let NAME = arg('name', null);
if (!NAME) {
  try { NAME = execSync('git config --global user.name', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim().split(/\s+/)[0]; } catch {}
  if (!NAME) { try { NAME = os.userInfo().username; } catch { NAME = ''; } }
}

const t0 = Date.now();
const { ctx, launchers } = await makeContext({ year: YEAR, home: HOME, env: HOME ? {} : undefined, log });
for (const l of launchers) if (l.data) log(`[${l.id}] ${l.data.sessions?.size || 0} agent sessions, ${(l.data.cwdPrefixes || []).length} worktree roots`);

// ---------- collect ----------
const ids = collectorIds().filter(id => !ONLY || ONLY.includes(id));
const agents = {};   // id → { id, label, parts: {via: part}, coverage, notes }
const foundIds = new Set(); // every agent session id the collectors found
const addParts = (id, label, res) => {
  for (const p of Object.values(res?.parts || {})) for (const sid of p.ids || []) foundIds.add(sid);
  const a = (agents[id] ||= { id, label, parts: {}, coverage: null, notes: [] });
  for (const [v, p] of Object.entries(res?.parts || {})) a.parts[v] = a.parts[v] ? mergeResults([a.parts[v], p]) : p;
  if (res?.coverage && !a.coverage) a.coverage = res.coverage;
  a.notes.push(...(res?.notes || []));
};
for (const id of ids) {
  const t = Date.now();
  try {
    const { mod, res } = await runCollector(id, ctx);
    if (Object.keys(res.parts || {}).length) addParts(id, mod.label || id, res);
    else if (flag('list')) addParts(id, mod.label || id, { notes: res.notes });
    for (const n of res.notes || []) log(`[${id}] note: ${n}`);
    log(`[${id}] ${Object.entries(res.parts || {}).map(([v, p]) => `${v}: ${p.A.sessions.length} sessions, ${p.A.prompts} prompts`).join('; ') || 'no data'} (${((Date.now() - t) / 1000).toFixed(1)}s)`);
  } catch (e) { log(`[${id}] FAILED: ${e.stack || e.message}`); }
}
// Conversations that live only inside a launcher's own store
for (const l of launchers) {
  if (!l.data || !l.mod?.collect || (ONLY && !ONLY.includes(l.id))) continue;
  try {
    // With --only, agent collectors were skipped: then "not found" means "not looked for", so launchers get no
    // foundSessionIds and add only agents that have no collector of their own.
    const res = await l.mod.collect({ ...ctx, foundSessionIds: ONLY ? undefined : foundIds, log: (...a) => log(`[${l.id}]`, ...a) });
    for (const n of res?.notes || []) log(`[${l.id}] note: ${n}`);
    // one or several agents whose conversations exist only in this launcher's store
    const list = Array.isArray(res?.agents) && res.agents.length ? res.agents : [res];
    for (const r of list) if (Object.keys(r?.parts || {}).length) addParts(r.agent || l.id, r.agentLabel || l.label, r);
  } catch (e) { log(`[${l.id}] collect FAILED: ${e.stack || e.message}`); }
}
// claude.ai chat export (optional, as in the original claude-wrapped)
let chat = null;
const CHAT = arg('chat', null);
if (CHAT) {
  try {
    const { scanChatExport } = await import('./lib/chat-export.mjs');
    const r = scanChatExport(path.resolve(CHAT), YEAR);
    if (!r.chat.conversations) {
      const yrs = Object.keys(r.seen.years).sort().reverse();
      throw new Error(r.seen.conversations ? `no chats from ${YEAR}${yrs.length ? ` (it has ${yrs.join(', ')})` : ''}` : 'no conversations in it');
    }
    addParts('claude-app', 'Claude app', { parts: { direct: { A: r.agg, minuteMap: r.minuteMap, extra: {} } } });
    chat = r.chat;
    log(`[claude-app] ${chat.conversations} chats from the claude.ai export`);
  } catch (e) { log(`Couldn't read the chat export: ${e.message}. Continuing without it.`); }
}

if (flag('list')) {
  for (const a of Object.values(agents)) {
    const vias = Object.entries(a.parts).map(([v, p]) => `${v} ${summarizePart(p).sessions}`).join(', ');
    console.log(`${a.id.padEnd(12)} ${vias || '-'}${a.notes.length ? '  · ' + a.notes[0] : ''}`);
  }
  for (const l of launchers) if (l.data) console.log(`${('launcher:' + l.id).padEnd(12)} ${l.data.sessions?.size || 0} sessions`);
  process.exit(0);
}

// An agent only a launcher knows (no collector of its own) is one if it ever ran a tool: a chat without tools is not.
const isAgent = a => collectorIds().includes(a.id) || a.id === 'claude-app' || Object.values(a.parts).some(p => Object.keys(p.A.tools || {}).length);
const present = Object.values(agents).filter(a => Object.keys(a.parts).length && isAgent(a));
if (!present.length) {
  log(`\nNo AI agent history from ${YEAR} found on this computer.`);
  log(`Checked: ${ids.join(', ')}. Older year? Add --year ${YEAR - 1}.`);
  process.exit(2);
}

// ---------- assemble ----------
const locale = loadLocale(LANG, { userDir: path.join(USER_DIR, 'locales') });
if (locale.fallback) log(`No "${LANG}" translation yet: the page is in English. (The agent running this skill can add one; see SKILL.md.)`);
else if (locale.dict !== locale.base) {
  const n = checkLocale(locale.dict, locale.lang).length;
  if (n) log(`${locale.file} is out of date (${n} problem(s)), so parts of the page are in English. Fix it with --check-locale ${LANG} and build again.`);
}
const minutes = mm => { let n = 0; for (let i = 0; i < mm.length; i++) n += mm[i]; return n; };
const minutesSince = (mm, idx) => { let n = 0; for (let i = Math.max(0, idx); i < mm.length; i++) n += mm[i]; return n; };
const dayIdx = day => Math.floor((new Date(day + 'T00:00:00') - new Date(YEAR, 0, 1)) / 60000);
const months = Array.from({ length: 12 }, (_, i) => `${YEAR}-${String(i + 1).padStart(2, '0')}`);
const viaLabel = v => v === 'direct' ? null : (launchers.find(l => l.id === v)?.label || v);
const base = { year: YEAR, name: NAME, private: PRIVATE, lang: locale.lang };

// Retention hints name a settings file; never let a user's folder names into the page (and none at all in --private).
const homeRe = new RegExp(os.homedir().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
const cleanRetention = r => r ? { howTo: r.howTo, ...(PRIVATE || !r.setting ? {} : { setting: String(r.setting).replace(homeRe, '~') }) } : null;
for (const a of present) {
  dropRecorded(Object.values(a.parts));
  // logsFrom: the first day from which the agent's logs are complete (null: the whole year)
  const c = a.coverage || {};
  a.logsFrom = c.logsFrom !== undefined ? c.logsFrom : c.partial && c.retention ? c.firstDay : null;
  a.covered = { id: a.id, product: a.label, logsFrom: a.logsFrom, retention: a.logsFrom ? cleanRetention(c.retention) : null };
  a.total = mergeResults(Object.values(a.parts));
  a.data = buildData(a.total, { ...base, brand: a.label, product: a.label, sourceId: a.id, origin: 'total', benchmark: a.id === 'claude', logsFrom: a.logsFrom });
  a.data.coverage.agents = [a.covered];
}
const logsFrom = present.map(a => a.logsFrom).filter(Boolean).sort().at(-1) || null;
const all = mergeResults(present.map(a => a.total));
const allMin = all.minuteMap;

// where: direct vs each launcher
const vias = [...new Set(present.flatMap(a => Object.keys(a.parts)))];
const viaParts = Object.fromEntries(vias.map(v => [v, mergeResults(present.map(a => a.parts[v]).filter(Boolean))]));
const viaHours = Object.fromEntries(vias.map(v => [v, minutes(viaParts[v].minuteMap) / 60]));
const sumViaHours = Object.values(viaHours).reduce((s, h) => s + h, 0) || 1;
const where = vias.map(v => ({
  via: v, label: viaLabel(v), hours: Math.round(viaHours[v]), prompts: viaParts[v].A.prompts || 0,
  sessions: viaParts[v].A.sessions?.length || 0, share: viaHours[v] / sumViaHours,
})).sort((x, y) => y.hours - x.hours);

// lineup: one row per agent
const lineup = present.map(a => {
  const d = a.data;
  return {
    id: a.id, product: a.label, hours: d.totals.activeHours, prompts: d.totals.prompts, days: d.totals.activeDays, tokens: d.totals.tokens,
    usd: d.value.usd, topModel: d.models[0]?.name || null, persona: d.personality?.key || null,
    firstDay: d.coverage.firstDay, lastDay: d.coverage.lastDay,
    monthly: months.map(m => d.monthly?.[m]?.hours || 0),
    via: Object.fromEntries(Object.entries(a.parts).map(([v, p]) => [v, Math.round(minutes(p.minuteMap) / 6) / 10])),
  };
}).filter(r => r.hours > 0 || r.prompts > 0 || r.tokens.high > 0).sort((x, y) => y.hours - x.hours || y.prompts - x.prompts);

// launchers: their share and own stats
const launcherInfo = launchers.filter(l => l.data || viaParts[l.id]).map(l => {
  const part = viaParts[l.id];
  const d = part ? buildData(part, { ...base, brand: l.label, product: l.label, sourceId: l.id, origin: 'via' }) : null;
  const st = l.data?.stats || {};
  const days = part ? dataDays([part]) : [];
  const firstDay = [st.firstDay, days[0]].filter(x => x && x.startsWith(String(YEAR))).sort()[0] || null;
  const since = firstDay ? dayIdx(firstDay) : 0;
  const allSince = minutesSince(allMin, since);
  return {
    id: l.id, label: l.label, firstDay, lastDay: [st.lastDay, days.at(-1)].filter(Boolean).sort().at(-1) || null,
    hours: d?.totals.activeHours || 0, prompts: d?.totals.prompts || 0, sessions: part?.A.sessions?.length || 0,
    tokens: d?.totals.tokens || { low: 0, high: 0 }, usd: d?.value.usd || { low: 0, high: 0 }, topModel: d?.models[0]?.name || null,
    shareSince: part && allSince ? minutesSince(part.minuteMap, since) / allSince : null,
    agents: present.filter(a => a.parts[l.id]).map(a => ({ id: a.id, product: a.label, hours: Math.round(minutes(a.parts[l.id].minuteMap) / 6) / 10 })).sort((x, y) => y.hours - x.hours),
    stats: { threads: st.threads, childThreads: st.childThreads, projects: st.projects, worktrees: st.worktrees, messages: st.messages, interThreadMessages: st.interThreadMessages },
  };
}).filter(x => x.hours > 0 || x.sessions > 0 || x.stats.threads).sort((x, y) => y.hours - x.hours);

const data = buildData(all, { ...base, brand: null, product: null, sourceId: 'all', origin: 'all', logsFrom });
// "Top N %" is an estimate and exists only for Claude Code (the curve is built on Claude Code spend, see README); the slide says so.
const claude = present.find(a => a.id === 'claude');
if (claude?.data.value.topPct != null) Object.assign(data.value, { topPct: claude.data.value.topPct, topFrom: claude.data.value.topFrom, benchmark: claude.data.value.benchmark });
Object.assign(data, {
  lang: locale.lang, credit: flag('no-credit') ? null : CREDIT, private: PRIVATE,
  lineup, where, launchers: launcherInfo, chat,
  prices: { updated: pricesMeta().updated },
});
data.coverage.agents = present.map(a => a.covered);

fs.mkdirSync(OUT, { recursive: true });
const main = render(data, OUT, `wrapped-${YEAR}`, { locale });
const pages = [{ slug: `wrapped-${YEAR}`, label: 'all', ...main, data }];
if (flag('per-agent')) {
  for (const a of present) {
    const d = { ...a.data, lang: locale.lang, credit: data.credit, private: PRIVATE };
    pages.push({ slug: `${a.id}-${YEAR}`, label: a.label, ...render(d, OUT, `${a.id}-${YEAR}`, { locale }), data: d });
  }
  writeIndex({ year: YEAR, out: OUT, pages, where, lineup, locale });
}

// ---------- report ----------
const T = data.totals;
const span = (r, f) => (Math.round(f(r.low) * 100) === Math.round(f(r.high) * 100) ? `${f(r.low)}` : `${f(r.low)}–${f(r.high)}`);
log(`\n${YEAR}: ${T.activeDays} days, ${T.activeHours} h, ${T.prompts} prompts, ${span(T.tokens, n => (n / 1e9).toFixed(2))}B tokens, ≈$${span(data.value.usd, n => n)} at API prices` + (data.unpriced.tokens ? ` (+${(data.unpriced.tokens / 1e6).toFixed(0)}M tokens without a public price)` : ''));
for (const r of lineup) log(`  ${r.product.padEnd(16)} ${String(r.hours).padStart(5)} h  ${String(r.prompts).padStart(6)} prompts  ${Object.entries(r.via).map(([v, h]) => `${v} ${h}h`).join(', ')}`);
for (const a of present) if (a.logsFrom && a.coverage?.retention) log(`  ${a.label}: older history was auto-deleted (full logs start ${a.logsFrom}). ${a.coverage.retention.howTo}`);
log(`Done in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

if (!flag('no-open')) {
  const p = main.htmlPath;
  try {
    const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', p]] : process.platform === 'darwin' ? ['open', [p]] : ['xdg-open', [p]];
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => log(`Couldn't open a browser; open the page yourself: ${p}`));
    child.unref();
  } catch {}
}
console.log(main.htmlPath);
