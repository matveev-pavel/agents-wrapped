// Claude Code collector.
//   1. Transcripts: <config>/projects/<project>/<session>.jsonl and subagents in <project>/<session>/subagents/*.jsonl,
//      scanned in worker threads (claude-scan-worker.mjs). Claude Desktop (Code tab), the VS Code / JetBrains
//      extensions and the Agent SDK write the same transcripts; `entrypoint` tells them apart.
//   2. Claude Code deletes transcripts older than `cleanupPeriodDays` (default 30). Prompts of a deleted session come
//      from history.jsonl (typed in the interactive CLI, matched by session id).
//   3. A day of a profile (config root) has one source of tokens. It is complete when the transcripts hold at least the
//      tool calls that stats-cache.json (the /stats cache) has for it; an incomplete day takes its tokens from
//      stats-cache.json alone. Profiles add up; roots that hold copies of the same data are one profile.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { Builder, dataDays, hasData } from '../lib/agg.mjs';
import { dropRecorded, mergeAgg } from '../lib/build.mjs';
import { PLACEHOLDER, dayKey, isControl } from '../lib/common.mjs';
import { requestCost } from '../lib/prices.mjs';
import { Split } from '../lib/via.mjs';
import { readJson, walk, mtime } from '../lib/io.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const id = 'claude';
export const label = 'Claude Code';
export const brand = 'Claude';
export const benchmark = true; // Anthropic's usage benchmark only makes sense for Claude Code

const DEFAULT_CLEANUP_DAYS = 30;
const tilde = (home, p) => (p.startsWith(home + path.sep) ? '~' + p.slice(home.length) : p);

// entrypoint field → entry label
export function entryOf(ep) {
  if (/^sdk|mcp|action/.test(ep || '')) return 'sdk'; // claude -p, the Agent SDK, `claude mcp serve`, GitHub Actions
  if (/desktop|local-agent|remote/.test(ep || '')) return 'desktop'; // the desktop app, Cowork, Claude Code on the web
  if (/vscode/.test(ep || '')) return 'vscode';
  if (/jetbrains/.test(ep || '')) return 'jetbrains';
  return 'cli';
}

// Config roots: CLAUDE_CONFIG_DIR (may hold several, comma-separated), ~/.claude, ~/.config/claude,
// plus homes reported by launchers (per-account homes).
function roots(ctx) {
  const P = ctx.paths;
  const env = P.env.CLAUDE_CONFIG_DIR;
  const defaults = env ? String(env).split(',').map(s => s.trim()).filter(Boolean).map(p => path.resolve(p))
    : [P.join('.claude'), path.join(P.xdgConfig, 'claude')];
  return ctx.homes('claude', defaults);
}

// First 64 KB of a transcript: cwd, entrypoint and the sessions this one was derived from (/clear, fork).
function headInfo(file) {
  let txt = '';
  try {
    const fd = fs.openSync(file, 'r'); const buf = Buffer.alloc(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0); fs.closeSync(fd);
    txt = buf.subarray(0, n).toString('utf8');
  } catch {}
  const derived = [];
  const m = txt.match(/\{"type":"derived-from".*?\]\}/);
  if (m) { try { for (const s of JSON.parse(m[0]).sessions || []) if (s.id) derived.push(s.id); } catch {} }
  const cwd = (txt.match(/"cwd":"((?:[^"\\]|\\.)*)"/) || [])[1];
  return {
    derived,
    entrypoint: (txt.match(/"entrypoint":"([^"]*)"/) || [])[1] || null,
    cwd: cwd ? JSON.parse(`"${cwd}"`) : null,
  };
}

async function scan(files, year, log, service) {
  if (!files.length) return { done: [], failed: 0, promptTimes: [] };
  // Keep a project's files in one worker: resumed and forked sessions repeat message ids across files of one project.
  const groups = {};
  for (const f of files) { const g = (groups[f.group] ||= { files: [], size: 0 }); g.files.push(f); try { g.size += fs.statSync(f.file).size; } catch {} }
  const gs = Object.values(groups).sort((a, b) => b.size - a.size);
  const nWorkers = Math.max(1, Math.min(8, (os.cpus()?.length || 2) - 1, gs.length));
  const buckets = Array.from({ length: nWorkers }, () => ({ files: [], size: 0 }));
  for (const g of gs) { const b = buckets.reduce((m, x) => (x.size < m.size ? x : m)); b.files.push(...g.files); b.size += g.size; }
  const t0 = Date.now();
  const promptTimes = [];
  const results = await Promise.all(buckets.filter(b => b.files.length).map(b => new Promise((resolve, reject) => {
    const w = new Worker(path.join(HERE, 'claude-scan-worker.mjs'), { workerData: { files: b.files, year, service } });
    w.on('message', m => { if (m.done) resolve(m); });
    w.on('error', reject);
  })));
  log(`${files.length} transcript files in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  for (const r of results) for (const p of r.promptTimes || []) promptTimes.push(p);
  return { done: results.flatMap(r => r.done), failed: results.reduce((n, r) => n + (r.failed || 0), 0), promptTimes };
}

// Prompts typed in the interactive CLI (history.jsonl), matched one by one against the human messages of the transcripts
// (transcriptPrompts(), built from the workers' promptTimes):
//   - a line with a sessionId whose session has a transcript is added only if that transcript has no prompt of the
//     session with the same text within MATCH_MS (or up to QUEUE_MS later: a message typed while the agent was busy is
//     written when it is sent). Time alone matches only a line whose text cannot be compared (it starts with a paste);
//     otherwise a missing prompt would take the slot of the next prompt typed a few seconds later. Such prompts go into
//     a light session with the same id that adds prompts and time, not another session (the transcript already counts
//     it). Sessions whose transcript was last written before the year are skipped as before.
//   - a line of a session without a transcript (deleted by cleanup) makes a light session: prompts, project, hours
//     (gaps between prompts up to 10 min, plus 10 min after the last one).
//   - an old line without a sessionId is covered by one transcript prompt of the same folder within MATCH_MS whose text
//     starts the same way; each transcript prompt covers one line, so a prompt of another session next to it does not.
// Commands (/clear, /exit, !ls) are not requests (common.mjs) and are left out of all of this.
// Several roots can hold copies of one history (a launcher's copy of the profile): a line seen in two roots counts once.
const MATCH_MS = 5000;
const QUEUE_MS = 30 * 60000;
// Comparable form of a prompt's text: the worker stores it for transcripts, history lines are checked against it.
const normText = t => String(t || '').replace(/\s+/g, ' ').trim().toLowerCase();
// first 200 characters (for lines the history shortened) + a hash of the whole text (so long prompts that share a
// template are still told apart)
export const promptKey = t => { const n = normText(t); return n.slice(0, 200) + '#' + createHash('sha1').update(n).digest('hex').slice(0, 16); };
// Words of a history line to compare, or '' when it has none (starts with a paste or an image).
function textHead(display) {
  const d = String(display || '').trim();
  if (/^\[(?:Pasted text|Image)/.test(d)) return '';
  return normText(d.split(PLACEHOLDER)[0]).slice(0, 40);
}
// The history line and a transcript prompt (key = promptKey of its text) say the same: the whole normalized text is
// equal. Only a line the history evidently shortened is compared by its beginning: up to a [Pasted text …] / [Image …]
// placeholder. A line that starts with a paste has nothing to compare: any text matches.
function sameText(display, key) {
  const d = String(display || '').trim();
  if (/^\[(?:Pasted text|Image)/.test(d)) return true;
  const parts = d.split(PLACEHOLDER);
  // only a [Pasted text …] / [Image …] placeholder shows that the history kept part of the prompt; "..." may be typed
  const cut = parts.length > 1 ? parts[0] : null;
  if (cut != null) { const head = normText(cut).slice(0, 200); return !head || key.startsWith(head); }
  return promptKey(d) === key;
}
// The lines of a root's history.jsonl that are requests of the year.
function historyLines(root, year, notes) {
  const file = path.join(root, 'history.jsonl');
  let text = '';
  try { if (fs.existsSync(file)) text = fs.readFileSync(file, 'utf8'); }
  catch (e) { notes.push('history.jsonl unreadable: ' + e.message); }
  const lines = [];
  for (const l of text.split('\n')) {
    if (!l) continue;
    let o; try { o = JSON.parse(l); } catch { continue; }
    const ts = Number(o.timestamp);
    if (!ts || new Date(ts).getFullYear() !== year) continue;
    const t = String(o.display || '').trim();
    if (!t || isControl(t)) continue;
    const sid = o.sessionId ? String(o.sessionId) : null;
    const key = sid || `${o.project}|${dayKey(new Date(ts))}`;
    lines.push({ ts, t, sid, key, project: o.project || null });
  }
  return lines;
}
// The history of one profile: a line its roots share counts once.
function historySessions(all, split, tr) {
  const lines = [...new Map(all.map(h => [`${h.key}\0${h.ts}\0${h.t}`, h])).values()];
  lines.sort((a, b) => a.ts - b.ts);
  const sess = new Map();
  let added = 0;
  for (const h of lines) {
    if (h.sid && tr.info.has(h.sid)) {
      const info = tr.info.get(h.sid);
      if (info.child) continue; // an agent's session: its prompts are not counted anyway
      if (tr.take(h.sid, h.ts, h.t)) continue;
      added++;
    } else if (h.sid ? tr.unscanned.has(h.sid) : tr.takeByFolder(h.project, h.ts, h.t)) continue;
    (sess.get(h.key) || sess.set(h.key, { id: h.sid, project: h.project, known: h.sid ? tr.info.get(h.sid) : null, items: [] }).get(h.key)).items.push(h);
  }
  let prompts = 0;
  const missingDays = new Set(); // days of sessions that have no transcript
  for (const h of sess.values()) {
    const k = h.known;
    const s = k ? split.session({ id: h.id, cwd: k.cwd || h.project, entry: k.entry, via: k.via, child: false })
      : split.session({ id: h.id, cwd: h.project, entry: 'cli' });
    for (const it of h.items) { s.prompt(it.ts, it.t); prompts++; }
    if (k) continue; // prompts added to a session the transcript already counts: no second session, no closing tail
    for (const it of h.items) missingDays.add(dayKey(new Date(it.ts)));
    s.event(h.items.at(-1).ts + 10 * 60000);
    s.end();
  }
  return { prompts, missingDays, added };
}

// One-to-one matching of history lines to transcript prompts (promptTimes from the workers).
function transcriptPrompts(promptTimes, info, unscanned) {
  const all = promptTimes.map(([ts, cwd, sids, key]) => ({ ts, cwd, sids: sids || [], key: key || '', usedId: false, usedFolder: false }))
    .sort((a, b) => a.ts - b.ts);
  const bySid = new Map();
  for (const p of all) for (const sid of p.sids) (bySid.get(sid) || bySid.set(sid, []).get(sid)).push(p);
  const under = (cwd, proj) => !proj || (cwd && (cwd === proj || cwd.startsWith(proj.endsWith(path.sep) ? proj : proj + path.sep)));
  const firstFrom = (list, t) => { let lo = 0, hi = list.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid].ts < t) lo = mid + 1; else hi = mid; } return lo; };
  const nearest = (list, ts, ok) => {
    let best = null;
    for (let i = firstFrom(list, ts - MATCH_MS); i < list.length && list[i].ts <= ts + MATCH_MS; i++) {
      const p = list[i];
      if (ok(p) && (!best || Math.abs(p.ts - ts) < Math.abs(best.ts - ts))) best = p;
    }
    return best;
  };
  return {
    info, unscanned,
    // a prompt of this session with the same text at the same time or sent a little later; a line without words to
    // compare: a prompt of the session at the same time
    take(sid, ts, text) {
      const list = bySid.get(sid) || [];
      if (!textHead(text)) {
        const p = nearest(list, ts, x => !x.usedId);
        if (p) p.usedId = true;
        return !!p;
      }
      let p = nearest(list, ts, x => !x.usedId && sameText(text, x.key));
      if (!p) for (let i = firstFrom(list, ts - MATCH_MS); i < list.length && list[i].ts <= ts + QUEUE_MS; i++) {
        if (!list[i].usedId && sameText(text, list[i].key)) { p = list[i]; break; }
      }
      if (p) p.usedId = true;
      return !!p;
    },
    // an old line without a session id: a prompt in the same folder at the same time with the same text
    takeByFolder(proj, ts, text) {
      const p = nearest(all, ts, x => !x.usedFolder && under(x.cwd, proj) && sameText(text, x.key));
      if (p) p.usedFolder = true;
      return !!p;
    },
  };
}

// Claude Code before 2.1.354 (2026-12-21) wrote token totals two to three times too high into its statistics and
// corrected only the days whose transcripts were still on disk: https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md
// ("token totals two to three times too high … saved ones are corrected for days whose transcripts are still on disk").
export const STATS_OVERCOUNT = { fixedOn: '2026-12-21', least: 2, most: 3 };

const kinds = u => [u.inputTokens || 0, u.outputTokens || 0, u.cacheReadInputTokens || 0, u.cacheCreationInputTokens || 0];
const sum = xs => xs.reduce((a, b) => a + b, 0);

// stats-cache.json → day → { toolCalls, messages, tokens: { model: n } }, days of the year. Tokens without a daily
// breakdown (more in modelUsage than in dailyModelTokens) are spread over the days without one, by message count.
export function statsDays(sc, year) {
  const days = {}, dated = new Set(), datedTokens = {};
  const at = d => (days[d] ||= { toolCalls: 0, messages: 0, tokens: {} });
  for (const a of sc.dailyActivity || []) { const r = at(a.date); r.toolCalls += a.toolCallCount || 0; r.messages += a.messageCount || 0; }
  for (const { date, tokensByModel } of sc.dailyModelTokens || []) {
    dated.add(date);
    for (const [m, n] of Object.entries(tokensByModel || {})) { const r = at(date); r.tokens[m] = (r.tokens[m] || 0) + n; datedTokens[m] = (datedTokens[m] || 0) + n; }
  }
  const undated = Object.entries(days).filter(([d, r]) => !dated.has(d) && r.messages);
  const messages = sum(undated.map(([, r]) => r.messages));
  for (const [m, u] of Object.entries(sc.modelUsage || {})) {
    const rest = sum(kinds(u)) - (datedTokens[m] || 0);
    if (rest > 0) for (const [, r] of undated) r.tokens[m] = rest * r.messages / messages;
  }
  return Object.fromEntries(Object.entries(days).filter(([d]) => d.startsWith(String(year))));
}

// day → what a snapshot recorded for it (counts and tokens by model), as one string
function dayRecords(sc) {
  const records = {};
  for (const a of sc.dailyActivity || []) (records[a.date] ||= [a.date]).push([a.messageCount || 0, a.sessionCount || 0, a.toolCallCount || 0]);
  for (const r of sc.dailyModelTokens || []) (records[r.date] ||= [r.date]).push(Object.entries(r.tokensByModel || {}).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
  return Object.fromEntries(Object.entries(records).map(([d, r]) => [d, JSON.stringify(r)]));
}

// The snapshots of one profile: a copy repeats the same record of a day, and such a record is counted once.
// → { days (see statsDays), mix: model → [input, output, cacheRead, cacheWrite] totals }
function combineStats(caches, year) {
  const days = {}, mix = {}, seen = new Set();
  for (const sc of caches) {
    const records = dayRecords(sc);
    for (const [d, day] of Object.entries(statsDays(sc, year))) {
      const key = records[d];
      if (seen.has(key)) continue;
      seen.add(key);
      mergeAgg(days[d] ||= {}, day);
    }
    for (const [m, u] of Object.entries(sc.modelUsage || {})) mergeAgg(mix, { [m]: kinds(u) });
  }
  return { days, mix };
}

// The tokens of an incomplete day, as a range with its API price: the split into input, output and cache follows the
// model's all-time split, the share of hour-long cache writes that of the person's transcripts.
function record(A, day, tokens, mix, hourShare) {
  for (const [model, n] of Object.entries(tokens)) {
    if (!(n > 0)) continue;
    const range = day < STATS_OVERCOUNT.fixedOn ? [n / STATS_OVERCOUNT.most, n / STATS_OVERCOUNT.least] : [n, n];
    const split = mix[model] || [0, 0, 1, 0];
    const [input, output, cacheRead, cacheWrite] = split.map(x => n * x / (sum(split) || 1));
    const usd = requestCost(model, { input, output, cacheRead, cacheWrite, cacheWrite1h: cacheWrite * hourShare }) || 0;
    (A.recorded[day] ||= {})[model] = { tokens: range.map(Math.round), usd: range.map(t => usd * t / n) };
  }
}

const nextDay = k => { const d = new Date(k + 'T12:00:00'); d.setDate(d.getDate() + 1); return dayKey(d); };

// Shape check of a stats-cache.json snapshot: → null if usable, else what is wrong (the snapshot is skipped).
function statsProblem(sc) {
  const obj = v => v != null && typeof v === 'object' && !Array.isArray(v);
  const num = v => v == null || (typeof v === 'number' && Number.isFinite(v));
  if (!obj(sc)) return 'not an object';
  for (const k of ['dailyActivity', 'dailyModelTokens']) {
    if (sc[k] == null) continue;
    if (!Array.isArray(sc[k])) return `${k} is not a list`;
    for (const r of sc[k]) {
      if (!obj(r) || typeof r.date !== 'string') return `${k} has an entry without a date`;
      if (!['messageCount', 'sessionCount', 'toolCallCount'].every(f => num(r[f]))) return `${k} has a non-numeric count`;
      if (r.tokensByModel != null && (!obj(r.tokensByModel) || !Object.values(r.tokensByModel).every(n => n != null && num(n)))) return `${k} has bad tokensByModel`;
    }
  }
  if (sc.modelUsage != null) {
    if (!obj(sc.modelUsage)) return 'modelUsage is not an object';
    for (const u of Object.values(sc.modelUsage)) {
      if (!obj(u) || !['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens'].every(f => num(u[f]))) return 'modelUsage has a bad entry';
    }
  }
  return null;
}

// Adds the aggregate r of a via label into { via → part }.
function addPart(into, via, r) {
  const acc = (into[via] ||= { A: {}, minuteMap: new Uint8Array(r.minuteMap.length), extra: {}, ids: [] });
  mergeAgg(acc.A, r.A);
  acc.ids.push(...(r.ids || []));
  for (let i = 0; i < r.minuteMap.length; i++) acc.minuteMap[i] |= r.minuteMap[i];
}

// → the roots grouped so that two with a common mark are in one group.
function groupCopies(roots) {
  let groups = [];
  for (const root of roots) {
    const marks = new Set(root.marks);
    const same = groups.filter(g => root.marks.some(m => g.marks.has(m)));
    for (const g of same) for (const m of g.marks) marks.add(m);
    groups = [...groups.filter(g => !same.includes(g)), { marks, roots: [...same.flatMap(g => g.roots), root] }];
  }
  return groups.map(g => g.roots);
}

export async function collect(ctx) {
  const { year, log } = ctx;
  const notes = [];
  const split = new Split(ctx);
  const rootList = roots(ctx);
  if (!rootList.length) return { parts: {}, coverage: { firstDay: null, logsFrom: null }, notes: ['No Claude Code config directory found.'] };

  // What each root holds. Roots with copies of the same data (a launcher's per-account home made from ~/.claude) are
  // one profile: they share a session or a day record of the statistics.
  const held = rootList.map(root => {
    const projectsDir = path.join(root, 'projects');
    const files = [...walk(projectsDir, n => n.endsWith('.jsonl'))].map(file => {
      const rel = path.relative(projectsDir, file).split(path.sep);
      const isSub = rel.length > 2; // <proj>/<sid>/subagents/<agent>.jsonl
      return { file, projectsDir, proj: rel[0], isSub, sid: isSub ? rel[1] : rel[1].replace(/\.jsonl$/, '') };
    });
    const history = historyLines(root, year, notes);
    const file = path.join(root, 'stats-cache.json');
    let stats = fs.existsSync(file) ? readJson(file) : null;
    const bad = !fs.existsSync(file) ? null : stats ? statsProblem(stats) : 'not JSON';
    if (bad) { notes.push(`stats-cache.json skipped (${bad}): ${tilde(ctx.paths.home, file)}`); stats = null; }
    const marks = [...files.map(f => f.sid), ...history.map(h => h.sid).filter(Boolean), ...(stats ? Object.values(dayRecords(stats)) : [])];
    return { files, history, stats, marks };
  });
  const profiles = groupCopies(held);

  // ---- 1. transcripts ----
  // The same session can sit in two roots of a profile: keep the bigger copy.
  const byKey = new Map();
  const known = new Set(); // every session id that has a transcript in any root, whatever its date
  const scanned = new Map(); // session id → its label, for main transcripts read this year
  const yearStart = new Date(year, 0, 1).getTime();
  profiles.forEach((profile, i) => {
    for (const { files } of profile) {
      const verdict = new Map(); // main session id → { via, child, entry, cwd }
      for (const { file, projectsDir, proj, isSub, sid } of files) {
        if (!isSub) known.add(sid);
        if (mtime(file) < yearStart) continue; // last written before the year: nothing to count
        let v = verdict.get(sid);
        if (!v) {
          const main = path.join(projectsDir, proj, sid + '.jsonl');
          const head = headInfo(fs.existsSync(main) ? main : file);
          const entry = entryOf(head.entrypoint);
          let c = split.classify({ id: sid, cwd: head.cwd, entry });
          // /clear and forks start a new session id; a launcher may only know the original one
          if (c.via === 'direct') for (const d of head.derived) { const cd = split.classify({ id: d }); if (cd.via !== 'direct') { c = cd; break; } }
          v = { ...c, entry, cwd: head.cwd };
          verdict.set(sid, v);
        }
        const key = isSub ? sid + '/' + path.basename(file) : sid;
        const size = (() => { try { return fs.statSync(file).size; } catch { return 0; } })();
        if (byKey.has(key) && byKey.get(key).size >= size) continue;
        if (!isSub) scanned.set(sid, { via: v.via, child: !!v.child, entry: v.entry, cwd: v.cwd });
        byKey.set(key, {
          size, file, profile: i, group: proj, sid: isSub ? path.basename(file, '.jsonl') : sid, isSub: isSub || v.child,
          via: v.via, cwd: v.cwd, entry: v.entry,
        });
      }
    }
  });
  const files = [...byKey.values()];
  const service = Object.fromEntries(Object.entries(ctx.via?.service || {}).map(([v, rs]) => [v, rs.map(r => [r.source, r.flags])]));
  const { done, failed, promptTimes } = await scan(files, year, log, service);
  if (failed) notes.push(`${failed} transcript files could not be read.`);
  const byProfile = profiles.map(() => ({})); // profile → via → part
  for (const r of done) addPart(byProfile[r.profile], r.via, r);
  const writes = [0, 0]; // cache writes in the transcripts: all, kept for an hour
  for (const mine of byProfile) for (const { A } of Object.values(mine)) (A.cacheWrites || []).forEach((n, i) => { writes[i] += n; });

  // ---- 2. profile by profile: sessions without transcripts, then incomplete days from its stats-cache.json ----
  const unscanned = new Set([...known].filter(sid => !scanned.has(sid)));
  const tr = transcriptPrompts(promptTimes, scanned, unscanned);
  const parts = {};
  let prompts = 0, added = 0, statsUsed = 0;
  const incomplete = []; // the incomplete days of all profiles
  for (const [i, profile] of profiles.entries()) {
    const mine = byProfile[i];
    const history = new Split(ctx);
    const h = historySessions(profile.flatMap(r => r.history), history, tr);
    for (const [v, r] of Object.entries(history.result())) addPart(mine, v, r);
    const stats = combineStats(profile.map(r => r.stats).filter(Boolean), year);
    const logs = {}; // day → tool calls in the transcripts (a day without any message is absent)
    for (const { A } of Object.values(mine)) mergeAgg(logs, A.logDays || {});
    const fromStats = Object.keys(stats.days).filter(d => h.missingDays.has(d) || !(d in logs) || stats.days[d].toolCalls > logs[d]);
    if (fromStats.length) {
      // the statistics have no session ids or folders: their days go to the `direct` part
      const A = (mine.direct ||= { ...new Builder(year).result(), ids: [] }).A;
      for (const d of fromStats) {
        (A.days[d] ||= { prompts: 0, sessions: 0 }).stats = true; // nobody knows whether a person was there: an active day
        record(A, d, stats.days[d].tokens, stats.mix, writes[0] ? writes[1] / writes[0] : 0);
      }
    }
    dropRecorded(Object.values(mine));
    for (const [v, r] of Object.entries(mine)) addPart(parts, v, r);
    prompts += h.prompts; added += h.added; statsUsed += fromStats.length;
    incomplete.push(...fromStats, ...h.missingDays);
  }
  const lastIncomplete = incomplete.sort().at(-1);
  const logsFrom = lastIncomplete ? nextDay(lastIncomplete) : null;
  if (added) notes.push(`${added} prompts found only in history.jsonl were added to sessions whose transcripts miss them.`);
  if (logsFrom) notes.push(`Transcripts are complete from ${logsFrom}. ${statsUsed} earlier day(s) take their tokens from stats-cache.json (as a range: Claude Code before 2.1.354 over-counted them), ${prompts} prompts come from history.jsonl.`);

  // ---- tidy up ----
  for (const [v, p] of Object.entries(parts)) {
    delete p.A.logDays; delete p.A.cacheWrites;
    p.ids = [...new Set(p.ids)]; // session ids seen (transcripts and history), for launchers
    p.extra.entrypoints = p.A.entrypoints;
    if (!hasData(p.A)) delete parts[v];
  }

  // retention: cleanupPeriodDays in settings.json (default 30 days)
  let cleanup = null;
  for (const root of rootList) { const s = readJson(path.join(root, 'settings.json')); if (s && s.cleanupPeriodDays != null) cleanup = Number(s.cleanupPeriodDays); }
  return {
    parts,
    coverage: {
      firstDay: dataDays(parts)[0] || null, logsFrom,
      retention: logsFrom && {
        setting: `cleanupPeriodDays in ${tilde(ctx.paths.home, path.join(rootList[0], 'settings.json'))} (${cleanup == null ? 'default ' + DEFAULT_CLEANUP_DAYS : cleanup} days)`,
        howTo: 'Set "cleanupPeriodDays": 400 in settings.json so Claude Code keeps a full year of transcripts.',
      },
    },
    notes,
  };
}
