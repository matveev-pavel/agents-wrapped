// T3 Code (pingdotgg/t3code). Home: $T3CODE_HOME, else ~/.t3 (same on every OS; desktop, web and `t3 service` share it).
// State: <home>/userdata (dev builds: <home>/dev) → statev2.sqlite (V2, WAL); state.sqlite (V1, before 0.1.0, frozen copy).
//   orchestration_v2_projection_provider_threads.payload_json $.nativeThreadRef.nativeId = the agent's own session id
//   (Claude Code session, Codex thread, OpenCode session, Pi session FILE PATH, ACP id), column driver = agent kind;
//   orchestration_v2_projection_threads.payload_json $.worktreePath, $.lineage.relationshipToParent ('subagent' | 'fork');
//   V1 tail: provider_session_runtime.resume_cursor_json ({resume} Claude / {threadId} Codex), projection_thread_sessions.
// <home>/userdata/settings.json: providerInstances.<id>.{driver, config.homePath, environment[]} → per-account agent homes;
// worktreesDirectory (default <home>/worktrees) and previousWorktreesDirectories.
// Agents write their usual logs (Codex app-server, Claude Agent SDK), so load() labels them.
import path from 'node:path';
import { openDb } from '../lib/io.mjs';
import {
  Span, addSession, agentId, columnSet, expandHome, firstLine, parseJson, readJsonFile, safeAll, tableSet, toMs, yearRange,
} from './_util.mjs';

export const id = 't3code';
export const label = 'T3 Code';

const agentOf = driver => agentId(driver) || String(driver || 'unknown');

function homes(P) {
  const bases = P.existing([P.env.T3CODE_HOME ? expandHome(P.env.T3CODE_HOME, P.home) : null, P.join('.t3')].filter(Boolean));
  const out = [];
  for (const base of bases) for (const sub of ['userdata', 'dev']) {
    const state = path.join(base, sub);
    const db = P.first(path.join(state, 'statev2.sqlite'), path.join(state, 'state.sqlite'));
    if (db) out.push({ base, state, db, settings: readJsonFile(path.join(state, 'settings.json'), {}) || {} });
  }
  return out;
}

// The same thread can be in several state dirs (userdata and dev, a copied home): each thread is counted from one copy,
// the one with the most rows about it (messages, runs, turns), then the first found. → Map thread_id → database file
async function threadOwners(found) {
  const best = new Map();
  for (const h of found) {
    const db = await openDb(h.db); if (!db) continue;
    try {
      const T = tableSet(db), score = new Map();
      for (const table of ['orchestration_v2_projection_threads', 'projection_threads', 'orchestration_v2_projection_messages',
        'orchestration_v2_projection_runs', 'orchestration_v2_projection_provider_turns']) {
        if (!T.has(table)) continue;
        for (const r of safeAll(db, [], 'T3 copies', `select thread_id as id, count(*) as n from ${table} group by thread_id`)) score.set(r.id, (score.get(r.id) || 0) + Number(r.n));
      }
      for (const [tid, n] of score) if (!best.has(tid) || n > best.get(tid).n) best.set(tid, { n, db: h.db });
    } finally { db.close(); }
  }
  return new Map([...best].map(([tid, v]) => [tid, v.db]));
}

// providerInstances → agent data roots (agentHomes convention). Codex shadow homes hold only auth: sessions live in homePath.
function instanceHomes(settings, P, agentHomes) {
  const add = (agent, dir) => { const d = expandHome(dir, P.home); if (d && path.isAbsolute(d)) (agentHomes[agent] ||= []).includes(d) || agentHomes[agent].push(d); };
  for (const inst of Object.values(settings.providerInstances || {})) {
    if (!inst || typeof inst !== 'object') continue;
    const env = Object.fromEntries((Array.isArray(inst.environment) ? inst.environment : []).filter(e => e?.name).map(e => [e.name, e.value]));
    const driver = agentOf(inst.driver);
    if (driver === 'claude') add('claude', inst.config?.homePath || env.CLAUDE_CONFIG_DIR);
    if (driver === 'codex') add('codex', inst.config?.homePath || env.CODEX_HOME);
    if (driver === 'pi') add('pi', env.PI_CODING_AGENT_DIR);
    if (driver === 'opencode' && env.XDG_DATA_HOME) add('opencode', path.join(expandHome(env.XDG_DATA_HOME, P.home) || '', 'opencode'));
  }
}

// Pi sessions are identified by file path in T3; the pi collector uses the id from the file header.
function piId(nativeId, P) {
  if (!/[\\/]/.test(nativeId) || !P.exists(nativeId)) return null;
  return parseJson(firstLine(nativeId))?.id || path.basename(nativeId, '.jsonl');
}

export async function load(ctx) {
  const { paths: P, year } = ctx;
  const found = homes(P);
  if (!found.length) return null;
  const [y0, y1] = yearRange(year);
  const sessions = new Map(), agentHomes = {}, notes = [], cwdPrefixes = new Set();
  const span = new Span(year);
  const st = { threads: 0, childThreads: 0, projects: 0, worktrees: 0, messages: 0, runs: 0, imported: 0 };
  const byAgent = {};
  const owners = await threadOwners(found), mine = (h, tid) => !owners.has(tid) || owners.get(tid) === h.db;
  const projects = new Set(), worktrees = new Set();
  for (const h of found) {
    const s = h.settings;
    instanceHomes(s, P, agentHomes);
    cwdPrefixes.add(expandHome(s.worktreesDirectory, P.home) || path.join(h.base, 'worktrees'));
    for (const d of s.previousWorktreesDirectories || []) if (expandHome(d, P.home)) cwdPrefixes.add(expandHome(d, P.home));
    const db = await openDb(h.db);
    if (!db) { notes.push(`Could not open ${path.basename(h.db)}`); continue; }
    try {
      const T = tableSet(db);
      const threads = new Map(); // thread_id → { child, deleted, agent, project, created, worktree, runs }
      if (T.has('orchestration_v2_projection_threads')) {
        for (const r of safeAll(db, notes, 'T3 threads', `select thread_id as id, project_id as project, created_at, deleted_at,
            json_extract(payload_json, '$.worktreePath') as wt, json_extract(payload_json, '$.lineage.relationshipToParent') as rel,
            json_extract(payload_json, '$.historyOrigin') as origin from orchestration_v2_projection_threads`)) {
          threads.set(r.id, { child: r.rel === 'subagent', deleted: !!r.deleted_at, project: r.project, created: toMs(r.created_at), worktree: r.wt, imported: String(r.id).startsWith('import:'), runs: [] });
          if (r.wt) cwdPrefixes.add(r.wt);
        }
        if (T.has('orchestration_v2_projection_subagents')) {
          for (const r of safeAll(db, notes, 'T3 subagents', 'select child_thread_id as id from orchestration_v2_projection_subagents where child_thread_id is not null')) {
            const t = threads.get(r.id); if (t) t.child = true;
          }
        }
        if (T.has('orchestration_v2_projection_runs')) {
          for (const r of safeAll(db, notes, 'T3 runs', 'select thread_id as id, requested_at as at from orchestration_v2_projection_runs')) {
            const t = threads.get(r.id); if (t) t.runs.push(toMs(r.at));
          }
        }
        if (T.has('orchestration_v2_projection_messages')) {
          for (const r of safeAll(db, notes, 'T3 messages', `select thread_id as id, created_at as at from orchestration_v2_projection_messages where role = 'user'`)) {
            const t = threads.get(r.id), ms = toMs(r.at);
            if (t && !t.child && !t.deleted && ms >= y0 && ms < y1 && mine(h, r.id)) st.messages++;
          }
        }
      }
      // Agent sessions (V2)
      const pcols = columnSet(db, 'orchestration_v2_projection_provider_threads');
      if (pcols.has('payload_json')) {
        const driverCol = pcols.has('driver') ? 'driver' : `json_extract(payload_json, '$.driver')`;
        for (const r of safeAll(db, notes, 'T3 provider threads', `select thread_id as tid, ${driverCol} as driver,
            json_extract(payload_json, '$.nativeThreadRef.nativeId') as nid from orchestration_v2_projection_provider_threads`)) {
          if (!r.nid) continue;
          const t = threads.get(r.tid) || {};
          // An imported terminal session with no run in T3 was only viewed there: it stays "direct".
          if (t.imported && !t.runs?.length) { st.imported++; continue; }
          t.agent = agentOf(r.driver);
          const ref = { agent: t.agent, threadId: r.tid, child: !!t.child };
          addSession(sessions, r.nid, ref);
          if (t.agent === 'pi') addSession(sessions, piId(r.nid, P), ref);
        }
      }
      // V1 tail: threads migrated from state.sqlite without a provider thread
      if (T.has('provider_session_runtime')) {
        for (const r of safeAll(db, notes, 'T3 V1 sessions', `select thread_id as tid, provider_name as driver, resume_cursor_json as cur from provider_session_runtime`)) {
          const cur = parseJson(r.cur, {}) || {}, agent = agentOf(r.driver);
          const nid = agent === 'claude' ? cur.resume : agent === 'codex' ? cur.threadId : (cur.resume || cur.sessionId);
          if (!nid || String(r.tid).startsWith('import:')) continue;
          addSession(sessions, nid, { agent, threadId: r.tid, child: false });
          const t = threads.get(r.tid); if (t && !t.agent) t.agent = agent;
        }
      }
      if (T.has('projection_thread_sessions')) {
        for (const r of safeAll(db, notes, 'T3 V1 thread sessions', `select thread_id as tid, provider_name as driver, provider_thread_id as nid from projection_thread_sessions where provider_thread_id is not null`)) {
          if (!String(r.tid).startsWith('import:')) addSession(sessions, r.nid, { agent: agentOf(r.driver), threadId: r.tid, child: false });
        }
      }
      if (!threads.size && T.has('projection_threads')) { // V1-only database
        for (const r of safeAll(db, notes, 'T3 V1 threads', 'select thread_id as id, project_id as project, created_at, deleted_at, worktree_path as wt from projection_threads')) {
          threads.set(r.id, { child: false, deleted: !!r.deleted_at, project: r.project, created: toMs(r.created_at), worktree: r.wt, runs: [] });
          if (r.wt) cwdPrefixes.add(r.wt);
        }
      }
      const hasRuns = T.has('orchestration_v2_projection_runs');
      for (const [tid, t] of threads) {
        if (!mine(h, tid)) continue; // counted from another copy of the state dir
        if (t.deleted || (t.imported && !t.runs.length)) continue;
        if (hasRuns && !t.runs.length && !t.agent) continue; // an empty draft thread ("New thread") was never run
        const times = t.runs.length ? t.runs : [t.created];
        const inYear = times.filter(ms => ms >= y0 && ms < y1);
        if (!inYear.length) continue;
        for (const ms of inYear) span.add(ms);
        st[t.child ? 'childThreads' : 'threads']++;
        st.runs += t.child ? 0 : inYear.length;
        if (t.project) projects.add(t.project);
        if (t.worktree) worktrees.add(t.worktree);
        const a = (byAgent[t.agent || 'unknown'] ||= { threads: 0, childThreads: 0 });
        a[t.child ? 'childThreads' : 'threads']++;
      }
      if (!T.has('orchestration_v2_projection_threads') && !T.has('projection_threads')) notes.push('T3 database has no thread tables (unknown version)');
    } finally { db.close(); }
    // T3 runs `agy` with its own data dir per profile: <state>/providers/antigravity/<profile>/antigravity-acp/conversations
    // (the antigravity collector looks for conversations/ a few levels down).
    for (const sub of P.existing(path.join(h.state, 'providers', 'antigravity'))) (agentHomes.antigravity ||= []).includes(sub) || agentHomes.antigravity.push(sub);
  }
  st.projects = projects.size; st.worktrees = worktrees.size;
  if (st.imported) notes.push(`${st.imported} terminal sessions imported into T3 without a T3 run stay "direct".`);
  const { imported, ...stats } = st;
  return {
    sessions,
    cwdPrefixes: [...cwdPrefixes].filter(Boolean),
    agentHomes,
    stats: { firstDay: span.firstDay, lastDay: span.lastDay, ...stats, byAgent },
    notes,
  };
}
