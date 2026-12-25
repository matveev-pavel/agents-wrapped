// Vibe Kanban (BloopAI/vibe-kanban, sunsetting; schema frozen since 2026-03). Data dir (Rust `directories`):
// macOS ~/Library/Application Support/ai.bloop.vibe-kanban, Linux $XDG_DATA_HOME/vibe-kanban, Windows %APPDATA%\bloop\vibe-kanban\data.
// DB: db.v2.sqlite (0.1.15+), else db.sqlite (older; after the upgrade it is a frozen copy — never read both).
// Ids are 16-byte BLOB UUIDs; times are RFC 3339 or "YYYY-MM-DD HH:MM:SS.fff" (UTC) in the same column.
//   new schema: workspaces(container_ref = worktree dir) ← sessions(executor) ← execution_processes(run_reason 'codingagent')
//               ← coding_agent_turns.agent_session_id (= Claude Code session id / Codex thread id / ACP id)
//   old schema (before 2025-12): task_attempts(executor, container_ref) ← execution_processes(task_attempt_id)
//               ← executor_sessions.session_id
// Worktrees: <temp>/vibe-kanban/worktrees/<4hex>-<slug> or <config.workspace_dir>/.vibe-kanban-workspaces. VK does not change
// agent homes, except `env` a user put into profiles.json.
import path from 'node:path';
import { Split } from '../lib/via.mjs';
import { openDb } from '../lib/io.mjs';
import { collectorIds } from '../lib/ctx.mjs';
import { Span, addSession, agentId, columnSet, expandHome, labelFromId, readJsonFile, safeAll, tableSet, toMs, yearRange } from './_util.mjs';

export const id = 'vibe-kanban';
export const label = 'Vibe Kanban';

const known = new Set(collectorIds());
const agentOf = ex => { const e = String(ex || '').split(':')[0]; return agentId(e) || e.toLowerCase().replace(/_/g, '-') || 'unknown'; };

function dataDirs(P) {
  return P.existing([
    path.join(P.appSupport, 'ai.bloop.vibe-kanban'),
    path.join(P.xdgData, 'vibe-kanban'),
    path.join(P.appData, 'bloop', 'vibe-kanban', 'data'),
    path.join(P.appData, 'bloop', 'vibe-kanban'),
  ]).map(dir => ({ dir, db: P.first(path.join(dir, 'db.v2.sqlite'), path.join(dir, 'db.sqlite')) })).filter(d => d.db);
}

// macOS temp dirs are stored as /var/folders/… while agents may log /private/var/folders/… (and the other way round)
const withAlias = p => (/^\/private\/var\//.test(p) ? [p, p.slice(8)] : /^\/var\//.test(p) ? [p, '/private' + p] : [p]);

function profileHomes(dir, P) {
  const homes = {};
  const visit = o => {
    if (!o || typeof o !== 'object') return;
    if (o.env && typeof o.env === 'object') for (const [k, v] of Object.entries(o.env)) {
      const a = k === 'CLAUDE_CONFIG_DIR' ? 'claude' : k === 'CODEX_HOME' ? 'codex' : null;
      const d = a && expandHome(String(v), P.home);
      if (d && path.isAbsolute(d) && P.exists(d)) (homes[a] ||= []).includes(d) || homes[a].push(d);
    }
    for (const v of Object.values(o)) visit(v);
  };
  visit(readJsonFile(path.join(dir, 'profiles.json'), null));
  return homes;
}

// Coding-agent turns as rows { vk, executor, sid, started, prompt, summary, container, created }
function turns(db, notes) {
  const T = tableSet(db);
  if (T.has('workspaces') && T.has('sessions') && T.has('execution_processes')) {
    const cat = T.has('coding_agent_turns'), wc = columnSet(db, 'workspaces');
    return safeAll(db, notes, 'VK turns', `select lower(hex(s.id)) as vk, s.executor as executor, ep.started_at as started, ${wc.has('container_ref') ? 'w.container_ref' : 'null'} as container,
        w.created_at as created, ${cat ? 'cat.agent_session_id' : 'null'} as sid, ${cat ? 'cat.prompt' : 'null'} as prompt, ${cat ? 'cat.summary' : 'null'} as summary
        from workspaces w join sessions s on s.workspace_id = w.id
        join execution_processes ep on ep.session_id = s.id and ep.run_reason = 'codingagent'
        ${cat ? 'left join coding_agent_turns cat on cat.execution_process_id = ep.id' : ''}`);
  }
  if (T.has('task_attempts') && T.has('execution_processes')) {
    const es = T.has('executor_sessions'), tc = columnSet(db, 'task_attempts');
    return safeAll(db, notes, 'VK legacy turns', `select lower(hex(ta.id)) as vk, ${tc.has('executor') ? 'ta.executor' : 'null'} as executor, ep.started_at as started,
        ${tc.has('container_ref') ? 'ta.container_ref' : tc.has('worktree_path') ? 'ta.worktree_path' : 'null'} as container, ta.created_at as created,
        ${es ? 'es.session_id' : 'null'} as sid, ${es && columnSet(db, 'executor_sessions').has('prompt') ? 'es.prompt' : 'null'} as prompt, null as summary
        from task_attempts ta join execution_processes ep on ep.task_attempt_id = ta.id and ep.run_reason = 'codingagent'
        ${es ? 'left join executor_sessions es on es.execution_process_id = ep.id' : ''}`);
  }
  notes.push('Vibe Kanban database has neither workspaces/sessions nor task_attempts (unknown version)');
  return [];
}

export async function load(ctx) {
  const { paths: P, year } = ctx;
  const found = dataDirs(P);
  if (!found.length) return null;
  const [y0, y1] = yearRange(year);
  const sessions = new Map(), notes = [], cwdPrefixes = new Set(), agentHomes = {};
  const span = new Span(year);
  const st = { threads: 0, worktrees: 0, projects: 0, messages: 0 };
  const byAgent = {};
  const temp = P.env.TMPDIR || P.env.TEMP || P.env.TMP;
  if (temp) for (const p of withAlias(path.join(temp, 'vibe-kanban', 'worktrees'))) cwdPrefixes.add(p);
  if (P.isLinux) cwdPrefixes.add('/var/tmp/vibe-kanban/worktrees');
  for (const { dir, db: file } of found) {
    const cfg = readJsonFile(path.join(dir, 'config.json'), {}) || {};
    const wsDir = expandHome(cfg.workspace_dir, P.home);
    if (wsDir) cwdPrefixes.add(path.join(wsDir, '.vibe-kanban-workspaces'));
    for (const [a, d] of Object.entries(profileHomes(dir, P))) (agentHomes[a] ||= []).push(...d);
    const db = await openDb(file);
    if (!db) { notes.push(`Vibe Kanban ${path.basename(file)} could not be opened`); continue; }
    try {
      if (tableSet(db).has('repos')) st.projects += safeAll(db, notes, 'VK repos', 'select count(*) as n from repos')[0]?.n || 0;
      const vkSessions = new Map(), workspaces = new Set();
      for (const r of turns(db, notes)) {
        const agent = agentOf(r.executor);
        if (r.container) for (const p of withAlias(r.container)) cwdPrefixes.add(p);
        addSession(sessions, r.sid, { agent, threadId: r.vk, child: false }); // dropped (rolled back) turns still ran
        const ms = toMs(r.started);
        if (!(ms >= y0 && ms < y1)) continue;
        span.add(ms); st.messages++;
        if (!vkSessions.has(r.vk)) vkSessions.set(r.vk, agent);
        const created = toMs(r.created);
        if (r.container && created >= y0 && created < y1) workspaces.add(r.container);
      }
      st.threads += vkSessions.size; st.worktrees += workspaces.size;
      for (const a of vkSessions.values()) (byAgent[a] ||= { threads: 0 }).threads++;
    } finally { db.close(); }
  }
  if (found.some(f => f.db.endsWith('db.sqlite'))) notes.push('Read the pre-0.1.15 Vibe Kanban database (db.sqlite).');
  return {
    sessions,
    cwdPrefixes: [...cwdPrefixes],
    agentHomes,
    stats: { firstDay: span.firstDay, lastDay: span.lastDay, ...st, byAgent },
    notes,
  };
}

// ---------- collect(): executors without an agent collector (VK keeps one prompt + final summary per turn, no tokens) ----------
export async function collect(ctx) {
  const { paths: P, year } = ctx;
  const [y0, y1] = yearRange(year);
  const splits = new Map(), notes = [];
  for (const { db: file } of dataDirs(P)) {
    const db = await openDb(file); if (!db) continue;
    try {
      const open = new Map();
      for (const r of turns(db, notes)) {
        const agent = agentOf(r.executor), ms = toMs(r.started);
        if (known.has(agent) || !(ms >= y0 && ms < y1)) continue;
        let split = splits.get(agent); if (!split) splits.set(agent, split = new Split(ctx));
        let s = open.get(r.vk); if (!s) open.set(r.vk, s = split.session({ id: r.vk, cwd: r.container, entry: 'vibe-kanban', via: id }));
        if (r.prompt) s.prompt(ms, r.prompt);
        if (r.summary) s.reply(ms + 1, agent, r.summary);
      }
      for (const s of open.values()) s.end();
    } finally { db.close(); }
  }
  const agents = [...splits].map(([agent, split]) => ({ agent, agentLabel: labelFromId(agent), parts: split.result() })).filter(a => Object.keys(a.parts).length);
  if (!agents.length) return { parts: {}, notes };
  notes.push(`Read from Vibe Kanban's database (no agent collector): ${agents.map(a => a.agentLabel).join(', ')}. One prompt and one reply per turn, no tokens.`);
  return { ...agents[0], agents, notes };
}
