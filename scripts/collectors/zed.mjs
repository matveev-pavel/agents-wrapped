// Zed Agent (the editor's own agent). Threads live in <data_dir>/threads/threads.db:
//   macOS   ~/Library/Application Support/Zed      Linux ${FLATPAK_XDG_DATA_HOME:-${XDG_DATA_HOME:-~/.local/share}}/zed
//   Windows %LOCALAPPDATA%\Zed
// Column `data` is zstd-compressed JSON (data_type 'zstd') or plain JSON in old rows. Three content shapes co-exist:
// DbThread 0.3.0 ({User}/{Agent} messages) and the Agent 1 formats 0.2.0 / 0.1.0 / unversioned ({role, segments}).
// Threads of external ACP agents (Claude Code, Codex, ...) are NOT stored here: their history is in the agent's own logs,
// and scripts/launchers/zed.mjs labels those sessions "via zed".
// Messages carry no timestamps: events are spread evenly between the thread's created_at and updated_at.
import path from 'node:path';
import { Split } from '../lib/via.mjs';
import { openDb, zstdDecompress } from '../lib/io.mjs';
import { scaleUsage, yearShare } from './_yearshare.mjs';

export const id = 'zed';
export const label = 'Zed Agent';

export function zedDataDirs(P) {
  if (P.isMac) return [path.join(P.appSupport, 'Zed')];
  if (P.isWin) return [path.join(P.localAppData, 'Zed')];
  return [P.env.FLATPAK_XDG_DATA_HOME && path.join(P.env.FLATPAK_XDG_DATA_HOME, 'zed'), path.join(P.xdgData, 'zed')].filter(Boolean);
}

const TOOLS = {
  terminal: 'Bash', sandboxed_terminal: 'Bash', edit_file: 'Edit', write_file: 'Write', read_file: 'Read',
  grep: 'Grep', find_path: 'Glob', list_directory: 'LS', fetch: 'WebFetch', search_web: 'WebSearch', web_search: 'WebSearch',
  spawn_agent: 'Agent', skill: 'Skill',
};
const CANCELED = 'Tool canceled by user';

function recordTool(s, ts, name, a) {
  if (!name) return;
  if (!a || typeof a !== 'object') a = {};
  let canon = TOOLS[name] || name;
  // old edit_file had a mode: create / overwrite write a whole file
  if (name === 'edit_file' && (a.mode === 'create' || a.mode === 'overwrite')) canon = 'Write';
  const edits = Array.isArray(a.edits) ? a.edits.map(e => e?.new_text).filter(t => typeof t === 'string') : [];
  s.tool(ts, canon, {
    command: a.command, file_path: a.path, content: a.content,
    new_string: edits.length ? edits.join('\n') : undefined,
    skill: a.name, subagent_type: name === 'spawn_agent' ? (a.label || 'spawn_agent') : undefined,
  });
}

function toolInput(t) {
  const i = t?.input;
  if (i && typeof i === 'object' && 'type' in i && 'value' in i) {
    if (i.type === 'json') return i.value;
    try { return JSON.parse(i.value); } catch {}
  } else if (i && typeof i === 'object') return i;
  try { return JSON.parse(t?.raw_input || '{}'); } catch { return {}; }
}

// → [{ kind: 'prompt'|'reply'|'event', text, tools: [{name, input}], canceled }]
function normalize(data) {
  const out = [];
  if (data.version === '0.3.0' || (Array.isArray(data.messages) && data.messages.some(m => m && typeof m === 'object' && ('User' in m || 'Agent' in m)))) {
    for (const m of data.messages || []) {
      if (m?.User) {
        const c = m.User.content || [];
        const text = c.map(b => (typeof b?.Text === 'string' ? b.Text : '')).filter(Boolean).join('\n');
        const image = c.some(b => b && 'Image' in b);
        out.push(text.trim() || image ? { kind: 'prompt', text: text || '[Image attachment]' } : { kind: 'event' });
      } else if (m?.Agent) {
        const c = m.Agent.content || [];
        const text = c.map(b => (typeof b?.Text === 'string' ? b.Text : '')).filter(Boolean).join('\n');
        const tools = c.filter(b => b?.ToolUse).map(b => ({ name: b.ToolUse.name, input: toolInput(b.ToolUse) }));
        const results = Object.values(m.Agent.tool_results || {});
        const canceled = results.some(r => (r?.content || []).some(x => x?.Text === CANCELED));
        out.push({ kind: 'reply', text, tools, canceled });
      } else out.push({ kind: 'event' }); // "Resume", {Compaction}
    }
    return out;
  }
  // Agent 1: 0.2.0 / 0.1.0 / unversioned
  for (const m of data.messages || []) {
    const segs = Array.isArray(m?.segments) ? m.segments : [];
    const text = segs.filter(x => x?.type === 'text' && typeof x.text === 'string').map(x => x.text).join('\n');
    if (m?.role === 'user') out.push(!m.is_hidden && text.trim() ? { kind: 'prompt', text } : { kind: 'event' });
    else if (m?.role === 'assistant') {
      const tools = (m.tool_uses || []).map(t => ({ name: t.name, input: t.input }));
      const canceled = (m.tool_results || []).some(r => r?.content === CANCELED);
      out.push({ kind: 'reply', text, tools, canceled });
    } else out.push({ kind: 'event' });
  }
  return out;
}

// row: { data_type, data } from node:sqlite (data is a Uint8Array), or { data_type, hex } from the sqlite3 CLI
// fallback, which cannot return BLOBs as bytes (they come back as text and zstd would be mangled).
export function decode(row) {
  let buf = row.hex != null ? Buffer.from(String(row.hex), 'hex') : row.data;
  if (buf == null) return null;
  if (typeof buf === 'string') buf = Buffer.from(buf, 'utf8');
  else buf = Buffer.from(buf);
  if (row.data_type === 'zstd') buf = zstdDecompress(buf);
  if (!buf) return null;
  try { return JSON.parse(buf.toString('utf8')); } catch { return null; }
}

export async function collect(ctx) {
  const { year, paths: P } = ctx;
  const split = new Split(ctx);
  const homes = ctx.homes('zed', zedDataDirs(P));
  const yStart = new Date(year, 0, 1).getTime(), yEnd = new Date(year + 1, 0, 1).getTime();
  const st = { threads: 0, subs: 0, bad: 0, dbs: 0, noTime: 0, crossYear: 0, copies: 0 };

  // cheap metadata pass over every threads.db first: skip threads outside the year without decompressing them, and keep
  // one copy of a thread that sits in two data dirs (the most recently updated one)
  const dbs = [], best = new Map(); // thread id → { db, r }
  for (const h of homes) {
    const file = path.join(h, 'threads', 'threads.db');
    if (!P.exists(file)) continue;
    const db = await openDb(file);
    if (!db) { st.bad++; continue; }
    st.dbs++; dbs.push(db);
    try {
      const cols = new Set(db.all('pragma table_info(threads)').map(r => r.name));
      const c = n => (cols.has(n) ? n : `null as ${n}`);
      for (const r0 of db.all(`select id, updated_at, ${c('created_at')}, ${c('parent_id')}, ${c('folder_paths')} from threads`)) {
        const r = { ...r0, created: Date.parse(r0.created_at || r0.updated_at) || 0, updated: Date.parse(r0.updated_at) || 0 };
        if (!(r.updated >= yStart && r.created < yEnd)) continue;
        const b = best.get(r.id);
        if (b) st.copies++;
        if (!b || r.updated > b.r.updated) best.set(r.id, { db, r });
      }
    } catch (e) { st.bad++; ctx.log('read failed:', e.message); }
  }
  const meta = [...best.values()];
  meta.sort((a, b) => (a.r.parent_id ? 1 : 0) - (b.r.parent_id ? 1 : 0) || a.r.created - b.r.created);
  try {
    for (const { db, r } of meta) {
      try {
        const row = db.get(`select data_type, ${db.cli ? 'hex(data) as hex' : 'data'} from threads where id = ?`, r.id);
        const data = row && decode(row);
        if (!data) { st.bad++; continue; }
        const parentId = r.parent_id || data.subagent_context?.parent_thread_id || undefined;
        const isSub = !!parentId;
        const cwd = r.folder_paths ? String(r.folder_paths).split('\n')[0] : undefined;
        const model = data.model?.model || 'unknown';
        const items = normalize(data);
        const start = r.created || r.updated, end = Math.max(r.updated, start);
        if (r.created === r.updated) st.noTime++;
        const tsAt = i => (items.length > 1 ? Math.round(start + (end - start) * i / (items.length - 1)) : start);
        const s = split.session({ id: r.id, cwd, parentId, isSub, entry: 'desktop' });
        items.forEach((it, i) => {
          const ts = tsAt(i);
          if (it.kind === 'prompt') s.prompt(ts, it.text);
          else if (it.kind === 'reply') {
            s.reply(ts, model, it.text);
            for (const t of it.tools) recordTool(s, ts, t.name, t.input);
            if (it.canceled) s.interrupt(ts);
          } else s.event(ts);
        });
        // cumulative_token_usage = all requests of the thread; input_tokens excludes cache.
        // request_token_usage is a per-turn snapshot of the context size: never summed.
        // A thread that crosses New Year: the year gets the share of its replies that fall inside it.
        const u = data.cumulative_token_usage || {};
        const usage = { input: u.input_tokens || 0, output: u.output_tokens || 0, cacheRead: u.cache_read_input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0 };
        const replies = items.map((it, i) => (it.kind === 'reply' ? tsAt(i) : 0)).filter(Boolean);
        const ys = yearShare(replies.length ? replies : [end], year);
        if (ys?.crosses) st.crossYear++;
        if (ys?.share && (usage.input || usage.output || usage.cacheRead || usage.cacheWrite)) s.usage(ys.at, model, scaleUsage(usage, ys.share));
        s.end();
        if (isSub) st.subs++; else st.threads++;
      } catch (e) { st.bad++; ctx.log('read failed:', e.message); }
    }
  } finally { for (const db of dbs) db.close(); }

  const parts = split.result();
  const days = Object.values(parts).flatMap(r => Object.keys(r.A.days || {})).sort();
  const notes = [];
  if (!homes.length) notes.push('No Zed data directory found.');
  else if (!st.dbs) notes.push('Zed is installed, but threads.db is missing (Zed Agent was never used).');
  else if (!st.threads && !st.subs) notes.push(`No Zed Agent threads in ${year}.`);
  if (st.threads || st.subs) notes.push('Zed Agent stores no per-message times: activity is spread between thread creation and last update; one model per thread.');
  if (st.crossYear) notes.push(`${st.crossYear} Zed threads cross a year boundary: their token totals are split by the share of replies in ${year}.`);
  if (st.copies) notes.push(`${st.copies} duplicate Zed thread(s) in another data dir skipped (one copy per thread id).`);
  if (st.bad) notes.push(`${st.bad} Zed threads could not be decoded.`);
  return { parts, coverage: { firstDay: days[0] || null, partial: false }, notes };
}
