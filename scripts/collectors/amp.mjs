// Amp (Sourcegraph). Data dir: ~/.local/share/amp on macOS and Windows (XDG_DATA_HOME is ignored there),
// ${XDG_DATA_HOME:-~/.local/share}/amp on Linux.
// Amp builds up to 2026-03-31 wrote each thread to <data dir>/threads/T-<uuid>.json; newer builds keep threads only on
// Amp's servers (readable with `amp threads export`, which needs the network and the user's account, so it is not used).
// Locally there is then only history.jsonl: up to 1000 prompt texts without times, which cannot be dated.
import fs from 'node:fs';
import path from 'node:path';
import { dataDays } from '../lib/agg.mjs';
import { Split } from '../lib/via.mjs';
import { mtime, readJson, readLines } from '../lib/io.mjs';

export const id = 'amp';
export const label = 'Amp';

const TOOLS = {
  Bash: 'Bash', bash: 'Bash', Read: 'Read', read_file: 'Read', edit_file: 'Edit', create_file: 'Write', Grep: 'Grep', grep: 'Grep',
  glob: 'Glob', Glob: 'Glob', list_directory: 'LS', Task: 'Agent', web_search: 'WebSearch', read_web_page: 'WebFetch',
  todo_write: 'TodoWrite', todo_read: 'TodoRead', skill: 'Skill',
};

function recordTool(s, ts, name, a) {
  if (!name) return;
  if (!a || typeof a !== 'object') a = {};
  s.tool(ts, name.startsWith('mcp__') ? name : TOOLS[name] || name, {
    command: a.cmd ?? a.command, file_path: a.path ?? a.file_path, content: a.content,
    new_string: a.new_str, skill: a.name, subagent_type: name === 'Task' ? (a.subagent_type || 'Task') : undefined,
  });
}

const fileUri = u => { if (typeof u !== 'string') return undefined; try { return u.startsWith('file:') ? decodeURIComponent(new URL(u).pathname) : u; } catch { return u; } };

export async function collect(ctx) {
  const { year, paths: P } = ctx;
  const split = new Split(ctx);
  const inYear = ts => ts && new Date(ts).getFullYear() === year;
  const def = P.isLinux ? path.join(P.xdgData, 'amp') : P.join('.local', 'share', 'amp');
  const homes = ctx.homes('amp', [def]);
  const st = { files: 0, sessions: 0, bad: 0, history: 0, latest: 0 };

  // The same thread can sit in two data dirs (the standard one and a launcher's per-account home): keep one copy per
  // thread id (the file name), the biggest, then the most recently written.
  const best = new Map();
  let copies = 0;
  for (const h of homes) {
    let names = [];
    try { names = fs.readdirSync(path.join(h, 'threads')).filter(n => /^T-.*\.json$/.test(n)); } catch {}
    for (const n of names) {
      const file = path.join(h, 'threads', n);
      let size = 0; try { size = fs.statSync(file).size; } catch {}
      const c = { n, file, size, mtime: mtime(file) }, b = best.get(n);
      copies++;
      if (!b || c.size > b.size || (c.size === b.size && c.mtime > b.mtime)) best.set(n, c);
    }
  }
  for (const { n, file } of best.values()) {
    const t = readJson(file);
    if (!t || !Array.isArray(t.messages)) { st.bad++; continue; }
    st.files++;
    const tid = t.id || n.replace(/\.json$/, '');
    const created = Number(t.created) || 0;
    if (created > st.latest) st.latest = created;
    const cwd = fileUri(t.env?.initial?.trees?.[0]?.uri);
    const meta = { id: tid, cwd, entry: 'cli' };
    let s = null;
    const open = () => (s ||= split.session(meta));
    const subs = new Map(); // parentToolUseId → subagent session (Task messages live in the same thread)
    const subOf = tu => { let x = subs.get(tu); if (!x) { open(); x = split.session({ id: `${tid}/${tu}`, parentId: tid, isSub: true, cwd, entry: 'cli' }); subs.set(tu, x); } return x; };
    // old schema: usageLedger events are the calls; their input includes cache, the split is on the message they point at
    const ledger = Array.isArray(t.usageLedger?.events) ? t.usageLedger.events : null;
    const byMsg = new Map(t.messages.map(m => [m.messageId, m]));
    let last = created;
    const fallback = m => created + (Number(m.messageId) || 0) * 1000;
    for (const m of t.messages) {
      const blocks = Array.isArray(m.content) ? m.content : [];
      if (m.role === 'user') {
        const ts = Number(m.meta?.sentAt) || fallback(m);
        last = Math.max(last, ts);
        if (!inYear(ts)) continue;
        const text = blocks.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n');
        if (text.trim()) open().prompt(ts, text);
        else if (blocks.some(b => b?.type === 'image')) open().prompt(ts, '[Image attachment]');
        else open().event(ts); // tool results
      } else if (m.role === 'assistant') {
        const ts = Date.parse(m.usage?.timestamp) || fallback(m);
        last = Math.max(last, ts);
        if (!inYear(ts)) continue;
        const target = m.parentToolUseId ? subOf(m.parentToolUseId) : open();
        const model = m.usage?.model || 'unknown';
        const text = blocks.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n');
        target.reply(ts, model, text);
        for (const b of blocks) if (b?.type === 'tool_use') recordTool(target, ts, b.name, b.input);
        if (m.state?.type === 'cancelled') open().interrupt(ts);
        const u = m.usage;
        if (!ledger && u) target.usage(ts, model, { oneRequest: true, input: u.inputTokens || 0, output: u.outputTokens || 0, cacheRead: u.cacheReadInputTokens || 0, cacheWrite: u.cacheCreationInputTokens || 0 });
      } else {
        const ts = fallback(m); // info: summaries, manual bash invocations — not prompts
        if (inYear(ts)) open().event(ts);
      }
    }
    for (const e of ledger || []) {
      const ts = Date.parse(e.timestamp) || last;
      if (!inYear(ts)) continue;
      const mu = byMsg.get(e.toMessageId)?.usage || {};
      const cr = mu.cacheReadInputTokens || 0, cw = mu.cacheCreationInputTokens || 0;
      open().usage(ts, e.model || mu.model || 'unknown', { oneRequest: true, input: Math.max(0, (e.tokens?.input || 0) - cr - cw), output: e.tokens?.output || 0, cacheRead: cr, cacheWrite: cw });
    }
    for (const x of subs.values()) x.end();
    if (s) { s.end(); st.sessions++; }
  }
  for (const h of homes) {
    try { for await (const line of readLines(path.join(h, 'history.jsonl'))) if (line.trim()) st.history++; } catch {}
  }

  const parts = split.result();
  const days = dataDays(parts);
  const notes = [];
  const serverOnly = homes.length > 0 && year >= 2026; // the year includes time after local threads stopped (2026-03-31)
  if (!homes.length) notes.push('No Amp data directory found.');
  else if (!st.files) notes.push('Amp keeps threads on its servers (local thread files stopped in March 2026): nothing to count locally.');
  else if (!st.sessions) notes.push(`No local Amp threads in ${year}.`);
  if (st.files && serverOnly) notes.push('Amp builds after 2026-03-31 keep threads only on Amp servers: later work is missing.');
  if (st.history) notes.push(`Amp history.jsonl has ${st.history} prompt texts without dates: not counted.`);
  if (st.bad) notes.push(`${st.bad} Amp thread files could not be read.`);
  if (copies > best.size) notes.push(`${copies - best.size} duplicate thread file(s) in another Amp data dir skipped (one copy per thread id).`);
  return { parts, coverage: { firstDay: days[0] || null, partial: serverOnly }, notes };
}
