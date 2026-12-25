// Aider: no central store. Every run appends to `.aider.chat.history.md` in the git root of the project (else the
// working dir), and interactive input goes to `.aider.input.history` next to it (prompt_toolkit FileHistory, with a
// timestamp per input). We look for these files in:
//   - the folders where other agents worked (cwd from Claude Code and Codex logs of this year) and their git roots;
//   - typical code folders under home (~/Projects, ~/code, ~/src, …), at most 4 levels deep;
//   - AIDER_CHAT_HISTORY_FILE and `chat-history-file:` in ~/.aider.conf.yml when they are absolute paths.
// The Markdown only has the start time of each run; prompt times come from the input history when it matches.
// Token lines are rounded by Aider (8.2k, 12k), so Aider tokens are approximate.
import fs from 'node:fs';
import path from 'node:path';
import { dataDays } from '../lib/agg.mjs';
import { Split } from '../lib/via.mjs';
import { readLines } from '../lib/io.mjs';

export const id = 'aider';
export const label = 'Aider';
export const brand = 'Aider';

const CHAT = '.aider.chat.history.md', INPUT = '.aider.input.history';
const TYPICAL = ['Projects', 'projects', 'Code', 'code', 'src', 'dev', 'Dev', 'Developer', 'work', 'Work', 'repos', 'Repos', 'git', 'GitHub', 'github',
  'workspace', 'Workspace', 'workspaces', 'Sites', 'source', 'Source', path.join('source', 'repos'), path.join('Documents', 'GitHub'), path.join('Documents', 'Projects'),
  path.join('Documents', 'Code'), path.join('Documents', 'dev'), 'Desktop'];
const SKIP = new Set(['node_modules', '.git', '.hg', '.svn', 'Library', '.cache', '.venv', 'venv', '.tox', '__pycache__', 'dist', 'build', 'target',
  '.next', '.nuxt', 'vendor', 'Pods', 'DerivedData', '.gradle', '.idea', '.terraform', 'site-packages', 'bower_components', '.pnpm-store', 'coverage']);
const MAX_DIRS = 40000;

// ---------- finding history files ----------
function scanTree(root, maxDepth, found, budget) {
  const go = (dir, depth) => {
    if (budget.left-- <= 0) return;
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.isFile() && e.name === CHAT) found.add(path.join(dir, e.name));
      else if (e.isDirectory() && depth < maxDepth && !SKIP.has(e.name) && !(e.name.startsWith('.') && e.name !== '.config')) go(path.join(dir, e.name), depth + 1);
    }
  };
  go(root, 0);
}

// cwd of the first record that has one (Claude Code: any line with "cwd"; Codex: the session_meta line).
async function firstCwd(file, maxLines = 30) {
  let n = 0;
  for await (const line of readLines(file)) {
    if (++n > maxLines) break;
    const m = line.match(/"cwd"\s*:\s*"((?:[^"\\]|\\.)+)"/);
    if (m) { try { return JSON.parse(`"${m[1]}"`); } catch { return m[1]; } }
  }
  return null;
}

async function agentProjectDirs(ctx) {
  const P = ctx.paths, out = new Set();
  // Claude Code: one folder per project; one transcript of each is enough.
  const claude = P.env.CLAUDE_CONFIG_DIR ? path.resolve(P.env.CLAUDE_CONFIG_DIR) : P.join('.claude');
  let projs = []; try { projs = fs.readdirSync(path.join(claude, 'projects')); } catch {}
  for (const p of projs) {
    let files = []; try { files = fs.readdirSync(path.join(claude, 'projects', p)).filter(f => f.endsWith('.jsonl')); } catch { continue; }
    for (const f of files.slice(0, 3)) { const c = await firstCwd(path.join(claude, 'projects', p, f)); if (c) { out.add(c); break; } }
  }
  // Codex: sessions/<year>/<mm>/<dd>/rollout-*.jsonl, first line has the cwd.
  const codex = P.env.CODEX_HOME ? path.resolve(P.env.CODEX_HOME) : P.join('.codex');
  const yearDir = path.join(codex, 'sessions', String(ctx.year));
  let n = 0;
  const walkCodex = async dir => {
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (n > 20000) return;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walkCodex(p);
      else if (e.name.startsWith('rollout-') && /\.jsonl(\.zst)?$/.test(e.name)) { n++; const c = await firstCwd(p, 1); if (c) out.add(c); }
    }
  };
  await walkCodex(yearDir);
  return out;
}

function gitRoot(dir) {
  let d = dir;
  for (let i = 0; i < 8 && d; i++) {
    if (fs.existsSync(path.join(d, '.git'))) return d;
    const up = path.dirname(d); if (up === d) break; d = up;
  }
  return null;
}

async function findHistoryFiles(ctx) {
  const P = ctx.paths, found = new Set();
  const budget = { left: MAX_DIRS };
  const check = dir => { const f = path.join(dir, CHAT); if (P.exists(f)) found.add(f); };
  for (const f of [P.env.AIDER_CHAT_HISTORY_FILE]) if (f && path.isAbsolute(f) && P.exists(f)) found.add(f);
  try {
    const conf = fs.readFileSync(P.join('.aider.conf.yml'), 'utf8').match(/^chat-history-file:\s*["']?([^"'\n#]+)/m);
    const f = conf?.[1]?.trim().replace(/^~(?=[\\/])/, P.home);
    if (f && path.isAbsolute(f) && P.exists(f)) found.add(f);
  } catch {}
  check(P.home);
  const seenDirs = new Set();
  for (const cwd of await agentProjectDirs(ctx)) {
    for (const d of [cwd, gitRoot(cwd)]) if (d && !seenDirs.has(d)) { seenDirs.add(d); check(d); }
  }
  // realpath.native also folds case on case-insensitive disks (~/Projects and ~/projects are one folder on macOS).
  const canon = p => { try { return fs.realpathSync.native(p); } catch { return p; } };
  const roots = new Map();
  for (const t of TYPICAL) { const r = P.join(t); if (P.exists(r) && !roots.has(canon(r))) roots.set(canon(r), r); }
  for (const r of roots.values()) scanTree(r, 4, found, budget);
  // Same file reached through a symlinked or differently-cased folder: keep one.
  const real = new Map();
  for (const f of found) { const r = canon(f); if (!real.has(r)) real.set(r, f); }
  return { files: [...real.values()], truncated: budget.left <= 0 };
}

// ---------- parsing ----------
const num = s => { const t = s.replace(/,/g, ''); return t.endsWith('k') ? Math.round(parseFloat(t) * 1000) : Number(t) || 0; };
const local = (y, mo, d, h, mi, s, frac = '0') => new Date(+y, +mo - 1, +d, +h, +mi, +s, Math.round(Number('0.' + frac) * 1000)).getTime();
const norm = t => t.replace(/\s+/g, ' ').trim();

// .aider.input.history → [{ ts, text }]
async function readInputHistory(file) {
  const out = [];
  if (!fs.existsSync(file)) return out;
  let cur = null;
  for await (const line of readLines(file)) {
    const m = line.match(/^# (\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)(?:\.(\d+))?/);
    if (m) { if (cur) out.push(cur); cur = { ts: local(m[1], m[2], m[3], m[4], m[5], m[6], m[7]), lines: [] }; continue; }
    if (cur && line.startsWith('+')) cur.lines.push(line.slice(1));
  }
  if (cur) out.push(cur);
  return out.map(e => ({ ts: e.ts, text: norm(e.lines.join('\n')) }));
}

// .aider.chat.history.md → [{ start, lines }]
async function readRuns(file) {
  const runs = [];
  let cur = null;
  for await (const line of readLines(file)) {
    const m = line.match(/^# aider chat started at (\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)/);
    if (m) { cur = { start: local(m[1], m[2], m[3], m[4], m[5], m[6]), lines: [] }; runs.push(cur); continue; }
    if (cur) cur.lines.push(line);
  }
  return runs;
}

function isClaude(model) { return /claude|anthropic|sonnet|opus|haiku/i.test(model || ''); }

function replayRun(s, run, inputs, st, nextStart) {
  let model = 'unknown', ts = run.start, prev = 'header';
  let block = null, answered = false, pendingText = false;
  // One request's usage waits for a "Cost:" line of its own (Aider prints it after the cache line), so the logged
  // cost and the tokens it covers go into one usage() call.
  let usage = null;
  const flushUsage = () => { if (usage) s.usage(usage.ts, usage.model, usage.u); usage = null; };
  s.event(run.start);
  const flushPrompt = () => {
    if (!block) return;
    const text = block.join('\n').trim();
    block = null;
    if (!text) return;
    // Timestamp from the input history: the next unused entry with the same text inside this run.
    const key = norm(text);
    while (inputs.i < inputs.list.length && inputs.list[inputs.i].ts < run.start - 1000) inputs.i++;
    for (let j = inputs.i; j < inputs.list.length && inputs.list[j].ts < nextStart; j++) {
      if (inputs.list[j].text === key) { ts = Math.max(ts, inputs.list[j].ts); inputs.i = j + 1; break; }
    }
    s.prompt(ts, text);
    st.prompts++;
    answered = false; pendingText = false;
  };
  const closeReply = () => { if (pendingText && !answered) { s.reply(ts, model, ''); st.replies++; } pendingText = false; };
  for (const raw of run.lines) {
    const line = raw.replace(/\s+$/, '');
    if (line.startsWith('####') && (block || prev === 'tool' || prev === 'header')) {
      if (!block) { closeReply(); block = []; }
      const t = line.slice(4).replace(/^ /, '');
      block.push(t === '<blank>' ? '' : t);
      prev = 'prompt';
      continue;
    }
    if (block && line !== '') flushPrompt();
    if (!line) continue;
    if (line.startsWith('> ') || line === '>' || /^Cost: \$/.test(line)) {
      prev = 'tool';
      const body = line.replace(/^>\s?/, '');
      let m;
      if ((m = body.match(/^(?:Main model|Model): (\S+)/))) model = m[1];
      else if (body.startsWith('Tokens:')) {
        const t = {};
        for (const x of body.matchAll(/([\d.,]+k?) (sent|cache write|cache hit|received)/g)) t[x[2]] = num(x[1]);
        const sent = t.sent || 0, cw = t['cache write'] || 0, hit = t['cache hit'] || 0;
        // `sent` = prompt_tokens (+ cache writes for Anthropic-style usage); Anthropic's prompt_tokens exclude cache hits,
        // OpenAI/DeepSeek ones include them.
        const input = cw ? Math.max(0, sent - cw) : isClaude(model) ? sent : Math.max(0, sent - hit);
        const cost = body.match(/Cost: \$([\d.]+) (?:message|request)/);
        s.reply(ts, model, ''); st.replies++;
        flushUsage();
        usage = { ts, model, u: { oneRequest: true, input, output: t.received || 0, cacheRead: hit, cacheWrite: cw, usd: cost ? Number(cost[1]) : undefined } };
        answered = true; pendingText = false;
      } else if (/^Cost: \$/.test(body) && answered) {
        // Cost on its own line (after a cache line): it belongs to the request whose tokens are still waiting.
        const cost = body.match(/^Cost: \$([\d.]+) (?:message|request)/);
        if (cost && Number(cost[1]) > 0) {
          if (usage && usage.u.usd == null) usage.u.usd = Number(cost[1]);
          else if (!usage) s.usage(ts, model, { usd: Number(cost[1]) });
        }
      } else if ((m = body.match(/^Applied edit to (.+)$/))) s.tool(ts, 'Edit', { file_path: m[1] });
      else if ((m = body.match(/^Commit [0-9a-f]{6,} /))) s.tool(ts, 'Bash', { command: 'git commit' });
      else if ((m = body.match(/^Running (.+)$/))) s.tool(ts, 'Bash', { command: m[1] });
      else if (/^\^C (KeyboardInterrupt|again to exit)/.test(body)) s.interrupt(ts);
      continue;
    }
    // Plain text: the model's answer.
    if (prev === 'prompt' || prev === 'text' || prev === 'tool') { pendingText = true; prev = 'text'; }
  }
  flushPrompt();
  closeReply();
  flushUsage();
}

export async function collect(ctx) {
  const { year } = ctx;
  const split = new Split(ctx);
  const notes = [];
  const st = { files: 0, runs: 0, prompts: 0, replies: 0 };
  const yearStart = new Date(year, 0, 1).getTime(), yearEnd = new Date(year + 1, 0, 1).getTime();
  const { files, truncated } = await findHistoryFiles(ctx);
  for (const file of files.sort()) {
    const runs = await readRuns(file);
    if (!runs.length) continue;
    st.files++;
    const dir = path.dirname(file);
    const inputs = { list: (await readInputHistory(path.join(dir, INPUT))).sort((a, b) => a.ts - b.ts), i: 0 };
    runs.forEach((run, n) => {
      const nextStart = runs[n + 1]?.start ?? Infinity;
      // A run started on 31 December can go on into January: the Builder keeps the events of the year one by one
      // (prompt times come from the input history), so only runs that cannot touch the year are skipped.
      if (run.start >= yearEnd || nextStart <= yearStart) return;
      if (run.start < yearStart && !inputs.list.some(e => e.ts >= yearStart && e.ts < nextStart)) return;
      // A run with only the banner is not a session (no prompt lines).
      if (!run.lines.some(l => l.startsWith('####'))) return;
      const s = split.session({ id: `${file}#${n}`, cwd: dir, entry: 'cli' });
      replayRun(s, run, inputs, st, nextStart);
      s.end();
      st.runs++;
    });
  }
  const parts = split.result();
  const days = dataDays(parts);
  if (!files.length) notes.push('No .aider.chat.history.md found in agent project folders or typical code folders.');
  else if (!days.length) notes.push(`No Aider runs in ${year} (${files.length} history files found).`);
  else notes.push(`Read ${st.files} Aider history files. Aider rounds token counts (e.g. 8.2k) and logs only each run's start time, so Aider tokens and hours are approximate.`);
  if (truncated) notes.push('Folder scan for Aider history stopped early (too many folders); some projects may be missed.');
  notes.push('Aider history files outside project folders seen by other agents and outside ~/Projects-like folders are not found.');
  return { parts, coverage: { firstDay: days[0] || null, logsFrom: null }, notes };
}
