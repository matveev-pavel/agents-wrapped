// Pi (pi-mono coding agent) and its fork Oh My Pi (omp): one JSONL file per session under
// `<agentDir>/sessions/--<encoded cwd>--/<timestamp>_<uuid>.jsonl`. agentDir is `~/.pi/agent`
// (`PI_CODING_AGENT_DIR` overrides it) and `~/.omp/agent` for omp (`OMP_CODING_AGENT_DIR`); same path on every OS.
// omp writes the same entries (plus a title line before the session header), so both count as `pi`.
import fs from 'node:fs';
import path from 'node:path';
import { dataDays } from '../lib/agg.mjs';
import { Split } from '../lib/via.mjs';
import { mtime, readJsonl, walk } from '../lib/io.mjs';

export const id = 'pi';
export const label = 'Pi';
export const brand = 'Pi';

const TOOLS = {
  bash: 'Bash', read: 'Read', edit: 'Edit', write: 'Write', grep: 'Grep', find: 'Glob', ls: 'LS',
  web_search: 'WebSearch', web_fetch: 'WebFetch', subagent: 'Agent', task: 'Agent', skill: 'Skill', todo_write: 'TodoWrite',
};

const tsOf = (entry, message) => {
  if (typeof message?.timestamp === 'number') return message.timestamp;
  const t = Date.parse(entry?.timestamp);
  return Number.isFinite(t) ? t : 0;
};

function textOf(content) {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.filter(b => b?.type === 'text').map(b => b.text).join('\n') : '';
}

// `/skill:name args` is expanded by Pi into `<skill name="name" …>body</skill>\n\nargs`: count it as the slash command.
function promptText(text) {
  const m = text.match(/^\s*<skill name="([^"]+)"[^>]*>[\s\S]*?<\/skill>\s*([\s\S]*)$/);
  return m ? `/skill:${m[1]} ${m[2]}`.trim() : text;
}

// omp clones (`/tan`) copy the parent with a boundary entry; pi forks copy history with original timestamps.
async function tanBoundary(file) {
  let last = -1, i = 0;
  for await (const e of readJsonl(file)) { if (e?.type === 'custom' && e.customType === 'tan-fork-boundary') last = i; i++; }
  return last;
}

// Session id from the header line (omp puts title lines before it); the file name ends in the same id.
function headerId(file) {
  let txt = '';
  try { const fd = fs.openSync(file, 'r'); const buf = Buffer.alloc(16 * 1024); const n = fs.readSync(fd, buf, 0, buf.length, 0); fs.closeSync(fd); txt = buf.subarray(0, n).toString('utf8'); } catch {}
  for (const line of txt.split('\n')) {
    if (!line.includes('"type":"session"')) continue;
    try { const o = JSON.parse(line); if (o?.type === 'session' && o.id) return String(o.id); } catch {}
  }
  return path.basename(file, '.jsonl').replace(/^.*_/, '');
}

// The same session can sit in two roots (the standard ~/.pi/agent and a launcher's per-account home): keep one copy
// per session id, the biggest (most entries), then the most recently written.
function onePerSession(files) {
  const best = new Map();
  for (const file of files) {
    let size = 0; try { size = fs.statSync(file).size; } catch {}
    const c = { file, size, mtime: mtime(file) };
    const dir = path.basename(path.dirname(file));
    const key = (/^run-/.test(dir) ? dir + '/' : '') + headerId(file); // subagent runs reuse ids only inside their run
    const b = best.get(key);
    if (!b || c.size > b.size || (c.size === b.size && c.mtime > b.mtime)) best.set(key, c);
  }
  return { files: [...best.values()].map(c => c.file), dropped: files.length - best.size };
}

export async function collect(ctx) {
  const { year, paths: P } = ctx;
  const split = new Split(ctx);
  const st = { bad: 0, files: 0, sessions: 0, inherited: 0 };
  const homes = ctx.homes('pi', [P.envDir('PI_CODING_AGENT_DIR', '.pi', 'agent'), P.envDir('OMP_CODING_AGENT_DIR', '.omp', 'agent')]);
  // A launcher may report `~/.pi` instead of `~/.pi/agent`.
  const roots = P.existing(homes.flatMap(h => [path.join(h, 'sessions'), path.join(h, 'agent', 'sessions')]));
  const all = roots.flatMap(r => walk(r, n => n.endsWith('.jsonl'))).filter(f => !f.split(/[\\/]/).includes('subagent-artifacts'));
  const { files, dropped } = onePerSession(all);

  for (const file of files) {
    st.files++;
    let header = null, session = null, skipUntilId = null, skipBeforeTs = 0, tanAt = -1, idx = -1;
    const isSub = file.split(/[\\/]/).some(seg => /^run-/.test(seg)); // pi-subagents child sessions
    const open = () => {
      if (!session) session = split.session({ id: header?.id || path.basename(file, '.jsonl'), cwd: header?.cwd, isSub, parentId: header?.parentSessionId || null, entry: 'cli' });
      return session;
    };
    const stats = { bad: 0 };
    for await (const entry of readJsonl(file, stats)) {
      idx++;
      if (entry?.type === 'session' && !header) {
        header = entry;
        if (entry.inheritedThroughEntryId) skipUntilId = entry.inheritedThroughEntryId;
        else if (entry.parentSession) {
          skipBeforeTs = Date.parse(entry.timestamp) || 0;
          tanAt = await tanBoundary(file);
        }
        continue;
      }
      if (!header) continue; // omp title line(s) before the header
      if (skipUntilId) { if (entry?.id === skipUntilId) skipUntilId = null; st.inherited++; continue; }
      if (idx < tanAt) { st.inherited++; continue; }
      if (entry?.type !== 'message') continue;
      const message = entry.message;
      const ts = tsOf(entry, message);
      if (skipBeforeTs && tanAt < 0 && ts < skipBeforeTs) { st.inherited++; continue; }
      if (!ts || new Date(ts).getFullYear() !== year) continue;
      const role = message?.role;
      if (role === 'user') {
        const text = textOf(message.content);
        const hasImage = Array.isArray(message.content) && message.content.some(b => b?.type === 'image');
        if (text.trim() || hasImage) open().prompt(ts, promptText(text) || '[Image attachment]');
      } else if (role === 'assistant') {
        const s = open();
        const blocks = Array.isArray(message.content) ? message.content : [];
        s.reply(ts, message.model, textOf(blocks));
        const u = message.usage;
        if (u) {
          const usd = u.cost?.total;
          s.usage(ts, message.model, { oneRequest: true,
            input: u.input || 0, output: u.output || 0, cacheRead: u.cacheRead || 0, cacheWrite: u.cacheWrite || 0,
            reasoning: u.reasoning || 0, usd: typeof usd === 'number' && usd > 0 ? usd : undefined,
          });
        }
        for (const b of blocks) {
          if (b?.type !== 'toolCall' || !b.name) continue;
          const a = b.arguments ?? {};
          s.tool(ts, TOOLS[b.name] || b.name, {
            command: a.command, file_path: a.path ?? a.file_path, content: a.content,
            new_string: a.new_string ?? a.newText, skill: a.skill ?? a.name, subagent_type: a.agent ?? a.subagent_type,
          });
        }
        if (message.stopReason === 'aborted') s.interrupt(ts);
      } else if (session && (role === 'toolResult' || role === 'bashExecution')) {
        session.event(ts);
      }
    }
    st.bad += stats.bad || 0;
    if (session) { session.end(); st.sessions++; }
  }

  const parts = split.result();
  const days = dataDays(parts);
  const notes = [];
  if (!roots.length) notes.push('No Pi or Oh My Pi session store found.');
  else if (!st.sessions) notes.push(`No Pi sessions in ${year}.`);
  if (st.inherited) notes.push(`${st.inherited} entries copied from a parent session by fork/clone skipped.`);
  if (st.bad) notes.push(`Skipped ${st.bad} bad JSON lines.`);
  if (dropped) notes.push(`${dropped} duplicate session file(s) in another Pi root skipped (one copy per session id).`);
  return { parts, coverage: { firstDay: days[0] || null, partial: false }, notes };
}
