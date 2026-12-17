// Claude Code collector.
//   1. Transcripts: <config>/projects/<project>/<session>.jsonl and subagents in <project>/<session>/subagents/*.jsonl,
//      scanned in worker threads (claude-scan-worker.mjs). Claude Desktop (Code tab), the VS Code / JetBrains
//      extensions and the Agent SDK write the same transcripts; `entrypoint` tells them apart.
//   2. Claude Code deletes transcripts older than `cleanupPeriodDays` (default 30). For sessions whose transcript is
//      gone we fall back to history.jsonl (prompts typed in the interactive CLI, matched by session id), and for days
//      without transcripts to stats-cache.json (the /stats cache: messages, sessions and tokens per day and model).
//      Those days are marked as estimates.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { Builder } from '../lib/agg.mjs';
import { mergeAgg } from '../lib/build.mjs';
import { dayKey } from '../lib/common.mjs';
import { Split } from '../lib/via.mjs';
import { readJson, walk, mtime } from '../lib/io.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const id = 'claude';
export const label = 'Claude Code';
export const brand = 'Claude';
export const benchmark = true; // Anthropic's usage benchmark only makes sense for Claude Code

// Built-in slash commands: they count as prompts but not as "your commands" on the slash slide.
const BUILTIN = new Set(['clear', 'compact', 'model', 'config', 'help', 'resume', 'login', 'logout', 'cost', 'status', 'exit', 'quit',
  'memory', 'permissions', 'doctor', 'init', 'mcp', 'hooks', 'agents', 'context', 'usage', 'rewind', 'effort', 'fast', 'vim', 'theme',
  'terminal-setup', 'ide', 'add-dir', 'export', 'bug', 'feedback', 'release-notes', 'statusline', 'upgrade', 'plugin', 'plugins',
  'output-style', 'todos', 'tasks', 'bashes', 'privacy-settings', 'rename', 'stats', 'insights', 'goal', 'loop', 'sandbox', 'btw',
  'copy', 'skills', 'remote-control', 'install-github-app']);

const DEFAULT_CLEANUP_DAYS = 30;
const DAY_MS = 86400000;
const tilde = (home, p) => (p.startsWith(home + path.sep) ? '~' + p.slice(home.length) : p);

// entrypoint field → entry label
export function entryOf(ep) {
  if (!ep) return 'cli';
  if (ep === 'cli') return 'cli';
  if (/^sdk/.test(ep)) return 'sdk';
  if (/desktop/.test(ep)) return 'desktop';
  if (/vscode/.test(ep)) return 'vscode';
  if (/jetbrains/.test(ep)) return 'jetbrains';
  return ep.replace(/^claude-/, '');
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
  if (!files.length) return { parts: {}, failed: 0, promptTimes: [] };
  // Keep a project's files in one worker: resumed sessions repeat message ids across files of one project.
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
  const parts = {};
  let failed = 0;
  for (const r of results) {
    failed += r.failed || 0;
    for (const p of r.promptTimes || []) promptTimes.push(p);
    for (const [v, p] of Object.entries(r.done)) {
      const acc = (parts[v] ||= { A: {}, minuteMap: new Uint8Array(p.minuteMap.length), extra: {}, ids: [] });
      mergeAgg(acc.A, p.A);
      acc.ids.push(...(p.ids || []));
      for (let i = 0; i < p.minuteMap.length; i++) acc.minuteMap[i] |= p.minuteMap[i];
    }
  }
  log(`${files.length} transcript files in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  return { parts, failed, promptTimes };
}

// Prompts typed in the interactive CLI (history.jsonl), matched one by one against the human messages of the transcripts
// (transcriptPrompts(), built from the workers' promptTimes):
//   - a line with a sessionId whose session has a transcript is added only if that transcript has no prompt of the
//     session with the same text within MATCH_MS (or up to QUEUE_MS later: a message typed while the agent was busy is
//     written when it is sent). Time alone matches only a line whose text cannot be compared (it starts with a paste);
//     otherwise a missing prompt would take the slot of the next prompt typed a few seconds later. Such prompts go into a light session with the same id that adds prompts and time,
//     not another session (the transcript already counts it). Built-in commands (/clear, /exit) are not added: /clear
//     is written to the next session's transcript and /exit to none. Sessions whose transcript was last written before
//     the year are skipped as before.
//   - a line of a session without a transcript (deleted by cleanup) makes a light session: prompts, project, hours
//     (gaps between prompts up to 10 min, plus 10 min after the last one).
//   - an old line without a sessionId is covered by one transcript prompt of the same folder within MATCH_MS whose text
//     starts the same way; each transcript prompt covers one line, so a prompt of another session next to it does not.
// Several roots can hold copies of one history (a launcher's copy of the profile): a line seen in two roots counts once.
const MATCH_MS = 5000;
const QUEUE_MS = 30 * 60000;
const PLACEHOLDER = /\[(?:Pasted text|Image)[^\]]*\]/g;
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
function historySessions(rootList, ctx, split, tr, notes) {
  const lines = [], seen = new Set();
  for (const root of rootList) {
    const file = path.join(root, 'history.jsonl');
    let text;
    try { if (!fs.existsSync(file)) continue; text = fs.readFileSync(file, 'utf8'); }
    catch (e) { notes.push('history.jsonl unreadable: ' + e.message); continue; }
    for (const l of text.split('\n')) {
      if (!l) continue;
      let o; try { o = JSON.parse(l); } catch { continue; }
      const ts = Number(o.timestamp);
      if (!ts || new Date(ts).getFullYear() !== ctx.year) continue;
      const t = String(o.display || '').trim();
      if (!t) continue;
      const sid = o.sessionId ? String(o.sessionId) : null;
      const key = sid || `${o.project}|${dayKey(new Date(ts))}`;
      const line = `${key}\0${ts}\0${t}`;
      if (seen.has(line)) continue;
      seen.add(line);
      lines.push({ ts, t, sid, key, project: o.project || null });
    }
  }
  lines.sort((a, b) => a.ts - b.ts);
  const sess = new Map();
  let added = 0;
  for (const h of lines) {
    if (h.sid && tr.info.has(h.sid)) {
      const info = tr.info.get(h.sid);
      if (info.child) continue; // an agent's session: its prompts are not counted anyway
      // Built-in commands are never added: /clear is written to the next session's transcript, /exit to none.
      if (BUILTIN.has((h.t.match(/^\/([\w:-]+)/) || [])[1])) continue;
      if (tr.take(h.sid, h.ts, h.t)) continue;
      added++;
    } else if (h.sid ? tr.unscanned.has(h.sid) : tr.takeByFolder(h.project, h.ts, h.t)) continue;
    (sess.get(h.key) || sess.set(h.key, { id: h.sid, project: h.project, known: h.sid ? tr.info.get(h.sid) : null, items: [] }).get(h.key)).items.push(h);
  }
  let prompts = 0, sessions = 0;
  const days = new Set();
  for (const h of sess.values()) {
    const k = h.known;
    const s = k ? split.session({ id: h.id, cwd: k.cwd || h.project, entry: k.entry, via: k.via, child: false })
      : split.session({ id: h.id, cwd: h.project, entry: 'cli' });
    for (const it of h.items) {
      // "[Pasted text #1 +20 lines]" placeholders carry no words of their own
      const clean = it.t.replace(PLACEHOLDER, ' ').trim() || it.t;
      s.prompt(it.ts, clean);
      prompts++; days.add(dayKey(new Date(it.ts)));
    }
    if (k) continue; // prompts added to a session the transcript already counts: no second session, no closing tail
    s.event(h.items.at(-1).ts + 10 * 60000);
    s.end();
    sessions++;
  }
  return { prompts, days, sessions, added };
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

// stats-cache.json (/stats): per-day messages/sessions/tool calls, per-day tokens by model (newer versions only) and
// all-time token totals by model with the input/output/cache split. Adds the days of the year that have no
// transcripts. Tokens without a daily breakdown are spread over the days without one, by message count.
// owns(d): this snapshot's record of day d is counted (a copy of a profile repeats the same records). Snapshots of
// independent profiles add up: dayState keeps the sessions the snapshots gave each day.
function statsCache(sc, ctx, part, skipDays, owns = () => true, dayState = new Map()) {
  if (!sc) return null;
  const Y = String(ctx.year);
  const A = part.A;
  const inYear = d => d.startsWith(Y);
  const target = d => inYear(d) && !skipDays.has(d) && owns(d);
  const activity = sc.dailyActivity || [];
  const dailyTok = {}; // model → date → tokens
  const datesWithTok = new Set();
  for (const r of sc.dailyModelTokens || []) {
    datesWithTok.add(r.date);
    for (const [m, n] of Object.entries(r.tokensByModel || {})) ((dailyTok[m] ||= {})[r.date] = n);
  }
  // Share of the undated remainder that belongs to target days: their messages / messages on all days without daily tokens
  const msgsNoTok = activity.filter(a => !datesWithTok.has(a.date)).reduce((s, a) => s + (a.messageCount || 0), 0);
  const msgsNoTokTarget = activity.filter(a => !datesWithTok.has(a.date) && target(a.date)).reduce((s, a) => s + (a.messageCount || 0), 0);
  const remainderShare = msgsNoTok ? msgsNoTokTarget / msgsNoTok : 0;

  const add = {}; let estTokens = 0;
  for (const [m, u] of Object.entries(sc.modelUsage || {})) {
    const parts = [u.inputTokens || 0, u.outputTokens || 0, u.cacheReadInputTokens || 0, u.cacheCreationInputTokens || 0];
    const total = parts.reduce((a, b) => a + b, 0);
    if (!total) continue;
    let dated = 0, datedTarget = 0;
    for (const [d, n] of Object.entries(dailyTok[m] || {})) { dated += n; if (target(d)) datedTarget += n; }
    const mine = datedTarget + Math.max(0, total - dated) * remainderShare;
    if (mine < 1) continue;
    const f = mine / total;
    add[m] = { tokens: mine, input: parts[0] * f, output: parts[1] * f, cacheRead: parts[2] * f, cacheWrite: parts[3] * f };
    estTokens += mine;
  }
  const targetDays = activity.filter(a => target(a.date));
  const msgs = targetDays.reduce((s, a) => s + Math.round((a.messageCount || 0) / 2), 0);
  for (const [m, x] of Object.entries(add)) {
    const mm = (A.models[m] ||= { msgs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, usd: 0, hasUsd: 0 });
    mm.input += Math.round(x.input); mm.output += Math.round(x.output); mm.cacheRead += Math.round(x.cacheRead); mm.cacheWrite += Math.round(x.cacheWrite);
    mm.msgs += Math.round(msgs * x.tokens / (estTokens || 1));
  }
  // tokens per day: the daily breakdown where it exists, the rest spread by message count
  const dayTok = {};
  for (const m of Object.keys(add)) for (const [d, n] of Object.entries(dailyTok[m] || {})) if (target(d)) dayTok[d] = (dayTok[d] || 0) + n;
  const withDaily = Object.values(dayTok).reduce((a, b) => a + b, 0);
  const rest = Math.max(0, estTokens - withDaily);
  const noDailyMsgs = targetDays.filter(d => !dayTok[d.date]).reduce((s, a) => s + (a.messageCount || 0), 0) || 1;
  let toolCalls = 0;
  for (const a of targetDays) {
    const dd = (A.days[a.date] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0 });
    const ds = dayState.get(a.date) || dayState.set(a.date, { sessions: 0 }).get(a.date);
    dd.history = true;
    // history.jsonl sessions of the day are among the stats sessions: the larger of the two counts
    ds.sessions += a.sessionCount || 0;
    if (ds.sessions > dd.sessions) { A.extraSessions = (A.extraSessions || 0) + ds.sessions - dd.sessions; dd.sessions = ds.sessions; }
    if (a.messageCount) { const n = Math.round(a.messageCount / 2); dd.msgs += n; A.assistantTurns = (A.assistantTurns || 0) + n; }
    dd.tokens += dayTok[a.date] || Math.round(rest * (a.messageCount || 0) / noDailyMsgs);
    toolCalls += a.toolCallCount || 0;
  }
  if (toolCalls) A.statsToolCalls = (A.statsToolCalls || 0) + toolCalls;
  return { days: targetDays.length, dates: targetDays.map(a => a.date), msgs, estTokens: Math.round(estTokens), toolCalls, lastComputedDate: sc.lastComputedDate || null };
}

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

export async function collect(ctx) {
  const { year, log } = ctx;
  const notes = [];
  const split = new Split(ctx);
  const rootList = roots(ctx);
  if (!rootList.length) return { parts: {}, coverage: { firstDay: null, partial: false }, notes: ['No Claude Code config directory found.'] };

  // ---- 1. transcripts ----
  // The same session can sit in two roots (a launcher's per-account home and ~/.claude): keep the bigger copy.
  const byKey = new Map();
  const known = new Set(); // every session id that has a transcript in any root, whatever its date
  const scanned = new Map(); // session id → its label, for main transcripts read this year
  const yearStart = new Date(year, 0, 1).getTime();
  for (const root of rootList) {
    const projectsDir = path.join(root, 'projects');
    const verdict = new Map(); // main session id → { via, child, entry, cwd }
    for (const file of walk(projectsDir, n => n.endsWith('.jsonl'))) {
      const rel = path.relative(projectsDir, file).split(path.sep);
      const proj = rel[0];
      const isSub = rel.length > 2; // <proj>/<sid>/subagents/<agent>.jsonl
      const sid = isSub ? rel[1] : rel[1].replace(/\.jsonl$/, '');
      if (!isSub) known.add(sid);
      if (mtime(file) < yearStart) continue; // last written before the year: nothing to count
      let v = verdict.get(sid);
      if (!v) {
        const main = path.join(projectsDir, proj, sid + '.jsonl');
        const head = headInfo(fs.existsSync(main) ? main : file);
        let c = split.classify({ id: sid, cwd: head.cwd });
        // /clear and forks start a new session id; a launcher may only know the original one
        if (c.via === 'direct') for (const d of head.derived) { const cd = split.classify({ id: d }); if (cd.via !== 'direct') { c = cd; break; } }
        v = { ...c, entry: entryOf(head.entrypoint), cwd: head.cwd };
        verdict.set(sid, v);
      }
      const key = isSub ? sid + '/' + path.basename(file) : sid;
      const size = (() => { try { return fs.statSync(file).size; } catch { return 0; } })();
      if (byKey.has(key) && byKey.get(key).size >= size) continue;
      if (!isSub) scanned.set(sid, { via: v.via, child: !!v.child, entry: v.entry, cwd: v.cwd });
      byKey.set(key, {
        size, file, group: root + '|' + proj, sid: isSub ? path.basename(file, '.jsonl') : sid, isSub: isSub || v.child,
        via: v.via, cwd: v.cwd, entry: v.entry,
      });
    }
  }
  const files = [...byKey.values()];
  const service = Object.fromEntries(Object.entries(ctx.via?.service || {}).map(([v, rs]) => [v, rs.map(r => [r.source, r.flags])]));
  const { parts, failed, promptTimes } = await scan(files, year, log, service);
  if (failed) notes.push(`${failed} transcript files could not be read.`);

  // ---- 2. sessions and days without transcripts ----
  const unscanned = new Set([...known].filter(sid => !scanned.has(sid)));
  const tr = transcriptPrompts(promptTimes, scanned, unscanned);
  const transcriptDays = new Set();
  for (const p of Object.values(parts)) for (const [k, d] of Object.entries(p.A.days || {})) if (d.prompts || d.msgs) transcriptDays.add(k);
  const firstTranscriptDay = [...transcriptDays].sort()[0] || null;
  let histPrompts = 0, histAdded = 0, histDays = new Set(), stats = null;
  try {
    const h = historySessions(rootList, ctx, split, tr, notes);
    histPrompts += h.prompts; histAdded += h.added; for (const d of h.days) histDays.add(d);
  } catch (e) { notes.push('history.jsonl unreadable: ' + e.message); }
  const histParts = split.result();
  for (const [v, r] of Object.entries(histParts)) {
    const acc = (parts[v] ||= { A: {}, minuteMap: new Uint8Array(r.minuteMap.length), extra: {}, ids: [] });
    mergeAgg(acc.A, r.A);
    acc.ids = [...new Set([...(acc.ids || []), ...(r.ids || [])])];
    for (let i = 0; i < r.minuteMap.length; i++) acc.minuteMap[i] |= r.minuteMap[i];
  }
  // stats-cache has no session ids or folders: its days go to the `direct` part. Snapshots of independent profiles add
  // up; a copy of a profile (a launcher's per-account home made from ~/.claude) repeats the same record of a day (same
  // counts, same tokens by model), and such a record is counted once. A snapshot of the wrong shape is skipped alone.
  const caches = [];
  for (const root of rootList) {
    const file = path.join(root, 'stats-cache.json');
    if (!fs.existsSync(file)) continue;
    const sc = readJson(file);
    const bad = sc ? statsProblem(sc) : 'not JSON';
    if (bad) notes.push(`stats-cache.json skipped (${bad}): ${tilde(ctx.paths.home, file)}`);
    else caches.push({ root, file, sc });
  }
  const seenRecords = new Map(); // day → records already counted
  const dayState = new Map();
  const statsDates = new Set();
  for (const { file, sc } of caches) {
    try {
      const records = new Map(); // day → its record in this snapshot
      const rec = d => records.get(d) || records.set(d, { act: [], tok: [] }).get(d);
      for (const a of sc.dailyActivity || []) rec(a.date).act.push([a.messageCount || 0, a.sessionCount || 0, a.toolCallCount || 0]);
      for (const r of sc.dailyModelTokens || []) rec(r.date).tok.push(Object.entries(r.tokensByModel || {}).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
      const dup = new Set();
      for (const [d, r] of records) {
        const sig = JSON.stringify(r);
        const seen = seenRecords.get(d) || seenRecords.set(d, new Set()).get(d);
        if (seen.has(sig)) dup.add(d); else seen.add(sig);
      }
      parts.direct ||= (() => { const r = new Builder(year).result(); return { A: JSON.parse(JSON.stringify(r.A)), minuteMap: r.minuteMap, extra: {}, ids: [] }; })();
      const st = statsCache(sc, ctx, parts.direct, transcriptDays, d => !dup.has(d), dayState);
      if (st) {
        for (const d of st.dates) statsDates.add(d);
        stats = stats ? { ...stats, estTokens: stats.estTokens + st.estTokens } : st;
        stats.days = statsDates.size;
      }
    } catch (e) { notes.push(`stats-cache.json unreadable (${e.message}): ${tilde(ctx.paths.home, file)}`); }
  }
  if (histAdded) notes.push(`${histAdded} prompts found only in history.jsonl were added to sessions whose transcripts miss them.`);

  // ---- tidy up ----
  for (const p of Object.values(parts)) {
    const A = p.A;
    p.ids = [...new Set(p.ids || [])]; // session ids seen (transcripts and history), for launchers
    for (const k of Object.keys(A.slash || {})) if (BUILTIN.has(k)) delete A.slash[k];
    p.extra.entrypoints = A.entrypoints;
  }
  for (const [v, p] of Object.entries(parts)) {
    const A = p.A;
    if (!(A.prompts || A.assistantTurns || Object.values(A.models || {}).some(m => m.msgs || m.input || m.output))) delete parts[v];
  }

  const allDays = new Set();
  for (const p of Object.values(parts)) for (const [k, d] of Object.entries(p.A.days || {})) if (d.prompts || d.msgs || d.tokens) allDays.add(k);
  const firstDay = [...allDays].sort()[0] || null;

  // retention: cleanupPeriodDays in settings.json (default 30 days)
  let cleanup = null;
  for (const root of rootList) { const s = readJson(path.join(root, 'settings.json')); if (s && s.cleanupPeriodDays != null) cleanup = Number(s.cleanupPeriodDays); }
  const keepDays = cleanup ?? DEFAULT_CLEANUP_DAYS;
  const span = (Math.min(Date.now(), new Date(year + 1, 0, 1).getTime()) - yearStart) / DAY_MS;
  const partial = keepDays < span && (!firstTranscriptDay || firstTranscriptDay > dayKey(new Date(yearStart + 7 * DAY_MS)));

  if (histPrompts || stats?.days) {
    notes.push(`Full transcripts start ${firstTranscriptDay || 'nowhere'}; sessions without a transcript come from history.jsonl (${histPrompts} prompts) and stats-cache.json (${stats?.days || 0} day(s), ~${stats?.estTokens || 0} tokens split by model totals).`);
    notes.push('Sessions and days rebuilt from history/stats have prompts, messages and estimated tokens, but no tools, projects for stats-only days, or replies text.');
  }
  return {
    parts,
    coverage: {
      firstDay, partial,
      transcriptsFrom: firstTranscriptDay,
      retention: {
        setting: `cleanupPeriodDays in ${tilde(ctx.paths.home, path.join(rootList[0], 'settings.json'))} (${cleanup == null ? 'default ' + DEFAULT_CLEANUP_DAYS : cleanup} days)`,
        howTo: 'Set "cleanupPeriodDays": 400 in settings.json so Claude Code keeps a full year of transcripts.',
      },
    },
    notes,
  };
}
