// Conductor (conductor.build), macOS only, closed source. DB: ~/Library/Application Support/com.conductor.app/conductor.db
// (SQLite, sqlx migrations). Schema known from third-party readers of Conductor 0.94 — every column is checked first.
//   sessions (one chat): id, workspace_id (→ workspaces.local_id OR workspaces.id), agent_type (NULL = claude), claude_session_id,
//     created_by_session_id (0.105: chat started by another chat's agent → child)
//   session_events (event_type 'agent', content.rawPayload.session_id | .thread_id) = the agent's own session id
//   workspaces.workspace_path: worktree, default <conductor_root_path>/workspaces/<repo>/<dir> (settings key, else ~/conductor);
//   older repos: <repo.root_path>/.conductor/<dir>
// Claude Code and Codex write their usual logs in ~/.claude and ~/.codex (users may set CLAUDE_CONFIG_DIR / CODEX_HOME in
// repo settings). collect() covers only agents without a collector (e.g. Muse).
import path from 'node:path';
import fs from 'node:fs';
import { Split } from '../lib/via.mjs';
import { openDb } from '../lib/io.mjs';
import { collectorIds } from '../lib/ctx.mjs';
import { Span, addSession, agentId, columnSet, expandHome, labelFromId, safeAll, tableSet, toMs, yearRange } from './_util.mjs';

export const id = 'conductor';
export const label = 'Conductor';

const known = new Set(collectorIds());
const agentOf = t => (t == null || t === '' ? 'claude' : agentId(t) || String(t));
const dbFile = P => P.first(path.join(P.appSupport, 'com.conductor.app', 'conductor.db'), path.join(P.join('Library', 'Application Support'), 'com.conductor.app', 'conductor.db'));

// CLAUDE_CONFIG_DIR / CODEX_HOME values in repo settings (JSON or TOML text) and legacy settings files
function envHomes(texts, P) {
  const homes = {};
  for (const t of texts) {
    if (!t) continue;
    for (const [, k, v] of String(t).matchAll(/["']?(CLAUDE_CONFIG_DIR|CODEX_HOME)["']?\s*[:=]\s*["']([^"'\n]+)["']/g)) {
      const d = expandHome(v, P.home); if (!d || !path.isAbsolute(d)) continue;
      const a = k === 'CODEX_HOME' ? 'codex' : 'claude';
      (homes[a] ||= []).includes(d) || homes[a].push(d);
    }
  }
  return homes;
}

const readText = f => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };

export async function load(ctx) {
  const { paths: P, year } = ctx;
  const file = dbFile(P);
  if (!file) return null;
  const [y0, y1] = yearRange(year);
  const notes = [], sessions = new Map(), cwdPrefixes = new Set();
  const span = new Span(year);
  const st = { threads: 0, childThreads: 0, projects: 0, worktrees: 0, messages: 0 };
  const byAgent = {};
  const configs = [readText(P.join('.conductor', 'settings.toml'))];
  const db = await openDb(file);
  if (!db) return { sessions, cwdPrefixes: [P.join('conductor', 'workspaces')], stats: {}, notes: ['conductor.db could not be opened'] };
  try {
    const T = tableSet(db);
    const root = (T.has('settings') && safeAll(db, notes, 'Conductor settings', `select value from settings where key = 'conductor_root_path'`)[0]?.value) || null;
    cwdPrefixes.add(path.join(expandHome(root, P.home) || P.join('conductor'), 'workspaces'));
    const rc = columnSet(db, 'repos');
    const repos = rc.has('id') ? safeAll(db, notes, 'Conductor repos', `select id, ${rc.has('root_path') ? 'root_path' : 'null'} as root, ${rc.has('hidden') ? 'hidden' : '0'} as hidden,
        ${rc.has('conductor_config') ? 'conductor_config' : 'null'} as config from repos`) : [];
    for (const r of repos) {
      if (!r.hidden) st.projects++;
      if (r.root) { cwdPrefixes.add(path.join(r.root, '.conductor')); configs.push(readText(path.join(r.root, '.conductor', 'settings.toml')), readText(path.join(r.root, '.conductor', 'settings.local.toml')), readText(path.join(r.root, 'conductor.json'))); }
      configs.push(r.config);
    }
    const wc = columnSet(db, 'workspaces');
    if (wc.has('workspace_path')) {
      for (const w of safeAll(db, notes, 'Conductor workspaces', `select workspace_path as p, ${wc.has('directory_name') ? 'directory_name' : 'null'} as dir,
          ${wc.has('created_at') ? 'created_at' : 'null'} as created from workspaces`)) {
        if (w.p && w.dir !== '.') cwdPrefixes.add(w.p); // '.' = the repo's own checkout
        const ms = toMs(w.created); if (w.dir !== '.' && ms >= y0 && ms < y1) { st.worktrees++; span.add(ms); }
      }
    } else if (T.has('workspaces')) notes.push('Conductor workspaces table has no workspace_path (unknown version): worktrees matched by the default root only');
    const sc = columnSet(db, 'sessions');
    if (!sc.has('id')) { notes.push('conductor.db has no sessions table (unknown version)'); }
    else {
      const col = (c, d = 'null') => (sc.has(c) ? c : d);
      const chats = new Map();
      for (const s of safeAll(db, notes, 'Conductor sessions', `select id, ${col('agent_type')} as agent, ${col('claude_session_id')} as csid, ${col('is_hidden', '0')} as hidden,
          ${col('created_at')} as created, ${col('last_message_at')} as last, ${col('created_by_session_id')} as parent from sessions`)) {
        const agent = agentOf(s.agent), child = !!s.parent; // 0.105: a chat started by another chat's agent
        chats.set(s.id, { agent, child, hidden: !!s.hidden, times: [toMs(s.created), toMs(s.last)] });
        const ref = { agent, threadId: s.id, child };
        addSession(sessions, s.csid, ref);
        addSession(sessions, s.id, ref); // old Claude chats pass --session-id = chat id
      }
      const ec = columnSet(db, 'session_events');
      if (ec.has('event_type') && ec.has('content')) {
        const notReverted = ec.has('reverted_at') ? 'and reverted_at is null' : '';
        for (const e of safeAll(db, notes, 'Conductor agent events', `select session_id as sid, coalesce(json_extract(content, '$.rawPayload.thread_id'),
            json_extract(content, '$.rawPayload.session_id'), json_extract(content, '$.rawPayload.event.thread_id')) as nid
            from session_events where event_type = 'agent' ${notReverted} and json_valid(content) group by sid, nid`)) {
          const c = chats.get(e.sid); if (c && e.nid) addSession(sessions, e.nid, { agent: c.agent, threadId: e.sid, child: c.child });
        }
        for (const e of safeAll(db, notes, 'Conductor user events', `select session_id as sid, ${ec.has('received_at') ? 'received_at' : 'null'} as at from session_events
            where event_type = 'userMessage' ${notReverted} and json_valid(content) and coalesce(json_extract(content, '$.state'), 'sent') = 'sent'`)) {
          const c = chats.get(e.sid), ms = toMs(e.at);
          if (c && !c.hidden && ms >= y0 && ms < y1) { if (!c.child) st.messages++; c.times.push(ms); }
        }
      }
      const mc = columnSet(db, 'session_messages');
      if (mc.has('role')) {
        for (const m of safeAll(db, notes, 'Conductor messages', `select session_id as sid, ${mc.has('sent_at') ? 'sent_at' : 'created_at'} as at from session_messages
            where role = 'user' ${mc.has('sent_at') ? 'and sent_at is not null' : ''}`)) {
          const c = chats.get(m.sid), ms = toMs(m.at);
          if (c && !c.hidden && ms >= y0 && ms < y1) { if (!c.child) st.messages++; c.times.push(ms); }
        }
      }
      for (const c of chats.values()) {
        if (c.hidden) continue;
        const inYear = c.times.filter(ms => ms >= y0 && ms < y1);
        if (!inYear.length) continue;
        for (const ms of inYear) span.add(ms);
        st[c.child ? 'childThreads' : 'threads']++;
        const a = (byAgent[c.agent] ||= { threads: 0 });
        if (c.child) a.childThreads = (a.childThreads || 0) + 1; else a.threads++;
      }
    }
  } finally { db.close(); }
  const agentHomes = Object.fromEntries(Object.entries(envHomes(configs, P)).map(([a, d]) => [a, P.existing(d)]).filter(([, d]) => d.length));
  return {
    sessions,
    cwdPrefixes: [...cwdPrefixes],
    agentHomes,
    stats: { firstDay: span.firstDay, lastDay: span.lastDay, ...st, byAgent },
    notes,
  };
}

// ---------- collect(): chats with agents that have no collector (prompts and activity times from conductor.db) ----------
export async function collect(ctx) {
  const { paths: P, year } = ctx;
  const file = dbFile(P); if (!file) return { parts: {}, notes: [] };
  const [y0, y1] = yearRange(year);
  const splits = new Map(), notes = [];
  const db = await openDb(file); if (!db) return { parts: {}, notes };
  try {
    const sc = columnSet(db, 'sessions');
    if (!sc.has('agent_type')) return { parts: {}, notes };
    const ec = columnSet(db, 'session_events'), mc = columnSet(db, 'session_messages');
    for (const s of safeAll(db, notes, 'Conductor sessions', `select id, agent_type as agent, ${sc.has('model') ? 'model' : 'null'} as model,
        ${sc.has('is_hidden') ? 'is_hidden' : '0'} as hidden, ${sc.has('created_by_session_id') ? 'created_by_session_id' : 'null'} as parent from sessions`)) {
      const agent = agentOf(s.agent);
      if (known.has(agent) || s.hidden) continue;
      let split = splits.get(agent); if (!split) splits.set(agent, split = new Split(ctx));
      // a chat started by another chat's agent (0.105), as in load(): tokens and tools count, prompts and sessions don't
      const x = split.session({ id: s.id, entry: 'conductor', via: id, child: !!s.parent });
      const items = [];
      if (ec.has('event_type')) for (const e of db.iterate(`select event_type as type, received_at as at, json_extract(content, '$.message') as text from session_events
          where session_id = ? and event_type in ('userMessage', 'agent') ${ec.has('reverted_at') ? 'and reverted_at is null' : ''}`, s.id)) items.push({ ts: toMs(e.at), user: e.type === 'userMessage', text: e.text });
      if (mc.has('role')) for (const m of db.iterate(`select role, ${mc.has('sent_at') ? 'sent_at' : 'created_at'} as at, content from session_messages where session_id = ?`, s.id)) if (m.at != null) items.push({ ts: toMs(m.at), user: m.role === 'user', text: m.content, reply: m.role === 'assistant' });
      items.sort((a, b) => a.ts - b.ts);
      for (const it of items) {
        if (!(it.ts >= y0 && it.ts < y1)) continue;
        if (it.user) x.prompt(it.ts, typeof it.text === 'string' ? it.text : '');
        else if (it.reply) x.reply(it.ts, s.model || agent, '');
        else x.event(it.ts);
      }
      x.end();
    }
  } finally { db.close(); }
  const agents = [...splits].map(([agent, split]) => ({ agent, agentLabel: labelFromId(agent), parts: split.result() })).filter(a => Object.keys(a.parts).length);
  if (!agents.length) return { parts: {}, notes };
  notes.push(`Read from conductor.db (no agent collector): ${agents.map(a => a.agentLabel).join(', ')}. No token counts.`);
  return { ...agents[0], agents, notes };
}
