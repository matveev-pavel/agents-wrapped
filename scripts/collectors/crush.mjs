// Crush (charmbracelet/crush): one SQLite database per project, <project>/.crush/crush.db (the `data_directory`).
// All project databases are listed in projects.json:
//   $CRUSH_GLOBAL_DATA/projects.json, else ${XDG_DATA_HOME:-~/.local/share}/crush/projects.json (macOS, Linux),
//   %LOCALAPPDATA%\crush\projects.json (Windows)
//   { "projects": [{ "path": "<work dir>", "data_dir": "<abs data dir>", "last_accessed": "<ISO>" }] }
// Tokens are NOT stored: sessions.prompt_tokens / completion_tokens are overwritten with the last step's context size.
// The only cumulative number is sessions.cost (USD, subagent cost rolled up into the root session).
import path from 'node:path';
import { Split } from '../lib/via.mjs';
import { openDb, readJson } from '../lib/io.mjs';

export const id = 'crush';
export const label = 'Crush';

const TOOLS = {
  bash: 'Bash', view: 'Read', edit: 'Edit', multiedit: 'Edit', write: 'Write', ls: 'LS', glob: 'Glob', grep: 'Grep',
  fetch: 'WebFetch', web_fetch: 'WebFetch', agentic_fetch: 'WebFetch', web_search: 'WebSearch', todos: 'TodoWrite',
  agent: 'Agent', agent_dispatch: 'Agent',
};

const secMs = v => { const n = Number(v) || 0; return n >= 1e11 ? n : n * 1000; };
const parse = (s, d) => { if (s == null) return d; try { return JSON.parse(s); } catch { return d; } };

function toolName(name) {
  if (name.startsWith('mcp__')) return name;
  const legacy = /^mcp_([^_]+)_(.+)$/.exec(name); // old saved sessions: mcp_<server>_<tool>, split at the first underscore
  if (legacy) return `mcp__${legacy[1]}__${legacy[2]}`;
  return TOOLS[name] || name;
}

function recordTool(s, ts, name, a) {
  if (!name) return;
  if (!a || typeof a !== 'object') a = {};
  const edits = Array.isArray(a.edits) ? a.edits.map(e => e?.new_string).filter(x => typeof x === 'string') : [];
  s.tool(ts, toolName(name), {
    command: a.command, file_path: a.file_path ?? a.path, content: a.content,
    new_string: a.new_string ?? (edits.length ? edits.join('\n') : undefined),
    subagent_type: name.startsWith('agent') ? name : undefined,
  });
}

// Message.IsPrompt(): a user message with visible text, not a `!command` (shell_command) and not a subagent/job report
function promptText(parts) {
  if (parts.some(p => p?.type === 'shell_command' || p?.type === 'sub_agent_report')) return null;
  const text = parts.filter(p => p?.type === 'text' && !p.data?.hidden && typeof p.data?.text === 'string').map(p => p.data.text).join('\n');
  if (text.trim()) return text;
  return parts.some(p => p?.type === 'image_url' || p?.type === 'binary') ? '[Image attachment]' : null;
}

export async function collect(ctx) {
  const { year, paths: P } = ctx;
  const split = new Split(ctx);
  const inYear = ts => ts && new Date(ts).getFullYear() === year;
  const globalDefaults = [
    P.env.CRUSH_GLOBAL_DATA && path.resolve(P.env.CRUSH_GLOBAL_DATA),
    P.isWin ? path.join(P.localAppData, 'crush') : path.join(P.xdgData, 'crush'),
  ].filter(Boolean);
  const globals = ctx.homes('crush', globalDefaults);
  const st = { projects: 0, dbs: 0, missing: 0, bad: 0, sessions: 0, subs: 0, cost: 0 };

  // project databases: registry entries (relative paths resolve against the home folder), plus CRUSH_DATA_DIR
  const abs = p => (path.isAbsolute(p) ? p : P.join(p));
  const cwdOf = new Map(); // crush.db → project work dir
  const add = (dir, cwd) => { if (!dir) return; const f = path.join(abs(dir), 'crush.db'); if (!cwdOf.has(f)) cwdOf.set(f, cwd ? abs(cwd) : path.dirname(abs(dir))); };
  for (const g of globals) {
    for (const p of readJson(path.join(g, 'projects.json'))?.projects || []) {
      st.projects++;
      add(p.data_dir || (p.path && path.join(p.path, '.crush')), p.path);
    }
  }
  if (P.env.CRUSH_DATA_DIR) add(path.resolve(P.env.CRUSH_DATA_DIR));
  const files = P.existing([...cwdOf.keys()]);
  st.missing = cwdOf.size - files.length;

  for (const file of files) {
    const db = await openDb(file);
    if (!db) { st.bad++; continue; }
    st.dbs++;
    const projectDir = cwdOf.get(file);
    try {
      const mcols = new Set(db.all('pragma table_info(messages)').map(r => r.name));
      const summary = mcols.has('is_summary_message') ? 'is_summary_message' : '0 as is_summary_message';
      const sessions = db.all('select id, parent_session_id, cost, created_at, updated_at from sessions');
      // roots first so subagents inherit the via label
      sessions.sort((a, b) => (a.parent_session_id ? 1 : 0) - (b.parent_session_id ? 1 : 0) || Number(a.created_at) - Number(b.created_at));
      for (const row of sessions) {
        const sid = String(row.id);
        if (sid.startsWith('title-')) continue; // title generation; its cost is already added to the parent
        const parentId = row.parent_session_id || undefined;
        const isSub = !!parentId;
        let s = null, lastTs = 0, lastAny = 0, prompts = 0;
        const models = {};
        const open = () => (s ||= split.session({ id: sid, parentId, isSub, cwd: projectDir, entry: 'cli' }));
        for (const m of db.iterate(`select role, parts, model, created_at, finished_at, ${summary} from messages where session_id = ? order by created_at, rowid`, sid)) {
          const ts = secMs(m.created_at);
          lastAny = Math.max(lastAny, ts, secMs(m.finished_at));
          if (!inYear(ts)) continue;
          if (ts > lastTs) lastTs = ts;
          const parts = parse(m.parts, []);
          if (m.role === 'user') {
            const text = m.is_summary_message ? null : promptText(parts);
            if (text) { open().prompt(ts, text); prompts++; } else open().event(ts);
          } else if (m.role === 'assistant') {
            const model = m.model || 'unknown';
            models[model] = (models[model] || 0) + 1;
            const text = parts.filter(p => p?.type === 'text' && typeof p.data?.text === 'string').map(p => p.data.text).join('\n');
            open().reply(ts, model, m.is_summary_message ? '' : text);
            for (const p of parts) {
              if (p?.type === 'tool_call') recordTool(s, ts, p.data?.name, parse(p.data?.input, {}));
              if (p?.type === 'finish' && p.data?.reason === 'canceled') s.interrupt(ts);
            }
            const fin = secMs(m.finished_at);
            if (fin > ts && inYear(fin)) { s.event(fin); if (fin > lastTs) lastTs = fin; }
          } else open().event(ts); // tool results
        }
        // cost: cumulative, includes subagents → only on root sessions, on the root's most used model, at the last message
        // (sessions.updated_at is bumped by triggers on any change, so it is not a reliable activity time)
        const cost = Number(row.cost) || 0;
        const costTs = lastAny;
        if (!isSub && cost > 0 && inYear(costTs)) {
          const model = Object.entries(models).sort((a, b) => b[1] - a[1])[0]?.[0] || 'unknown';
          open().usage(costTs, model, { usd: cost });
          st.cost += cost;
        }
        if (s) { s.end(); if (isSub) st.subs++; else if (prompts) st.sessions++; }
      }
    } catch (e) { st.bad++; ctx.log('read failed:', e.message); }
    finally { db.close(); }
  }

  const parts = split.result();
  const days = Object.values(parts).flatMap(r => Object.keys(r.A.days || {})).sort();
  const notes = [];
  if (!globals.length && !files.length) notes.push('No Crush data found (projects.json missing).');
  else if (!st.sessions && !st.subs) notes.push(`No Crush sessions in ${year}.`);
  if (st.dbs) notes.push('Crush stores no token counts locally, only the session cost in USD (0 for subscriptions and local models).');
  if (st.missing) notes.push(`${st.missing} Crush projects from projects.json no longer have a database (moved or deleted).`);
  if (st.bad) notes.push(`${st.bad} Crush databases could not be read.`);
  return { parts, coverage: { firstDay: days[0] || null, partial: false }, notes };
}
