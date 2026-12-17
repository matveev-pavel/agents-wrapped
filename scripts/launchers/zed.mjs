// Zed as a launcher: the editor starts external agents over ACP (Claude Code, Codex, Gemini CLI, Goose, ...).
// Their conversations are written by the agent itself (e.g. ~/.codex/sessions/.../rollout-…-<id>.jsonl); Zed keeps only
// sidebar metadata in <data_dir>/db/0-<channel>/db.sqlite, table sidebar_threads:
//   thread_id BLOB, session_id TEXT (= the agent's own session id), agent_id TEXT (NULL or "Zed Agent" = native agent,
//   "codex-acp", "claude-acp", "gemini", ... = registry id of the external agent), created_at, updated_at, folder_paths, archived
// Native Zed Agent threads are counted by scripts/collectors/zed.mjs: they are neither labelled here nor part of the
// launcher's own numbers (threads, projects, dates), which describe external ACP agents only.
import fs from 'node:fs';
import path from 'node:path';
import { openDb } from '../lib/io.mjs';
import { zedDataDirs } from '../collectors/zed.mjs';

export const id = 'zed';
export const label = 'Zed';

// Zed ACP registry id → collector id (anything else: registry id without the -acp suffix)
const AGENTS = {
  'claude-acp': 'claude', 'claude-code': 'claude', 'codex-acp': 'codex', codex: 'codex', gemini: 'gemini', 'qwen-code': 'qwen',
  opencode: 'opencode', 'opencode-v2': 'opencode', kilo: 'kilo', cline: 'cline', goose: 'goose', kimi: 'kimi', 'kimi-code': 'kimi',
  'grok-build': 'grok', 'pi-acp': 'pi', 'factory-droid': 'droid', 'github-copilot-cli': 'copilot', cursor: 'cursor',
  'antigravity-acp': 'antigravity', kiro: 'kiro', 'amp-acp': 'amp',
};
const NATIVE = new Set(['', 'Zed Agent', 'zed', 'native']);
export const agentOf = agentId => AGENTS[agentId] || String(agentId).replace(/-acp$/, '');

const ymd = ms => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

export async function load(ctx) {
  const { year, paths: P } = ctx;
  const sessions = new Map();
  const st = { found: false, threads: 0, native: 0, projects: new Set(), byAgent: {}, first: 0, last: 0 };
  const seenThreads = new Set(); // a thread listed in two channel databases counts once
  const notes = [];
  for (const dir of P.existing(zedDataDirs(P))) {
    let channels = [];
    try { channels = fs.readdirSync(path.join(dir, 'db')).filter(n => /^0-/.test(n)); } catch {}
    for (const ch of channels) {
      const file = path.join(dir, 'db', ch, 'db.sqlite');
      if (!P.exists(file)) continue;
      const db = await openDb(file);
      if (!db) { notes.push(`Could not open Zed workspace database ${ch}.`); continue; }
      try {
        if (!db.tables().includes('sidebar_threads')) continue;
        st.found = true;
        for (const r of db.all('select hex(thread_id) as tid, session_id, agent_id, created_at, updated_at, folder_paths from sidebar_threads')) {
          const native = r.agent_id == null || NATIVE.has(String(r.agent_id));
          const t = Date.parse(r.created_at || r.updated_at) || 0;
          if (native) { if (t && new Date(t).getFullYear() === year) st.native++; continue; }
          const agent = agentOf(r.agent_id);
          if (r.session_id && !sessions.has(String(r.session_id))) sessions.set(String(r.session_id), { agent, threadId: r.tid, child: false });
          if (!t || new Date(t).getFullYear() !== year) continue;
          const key = r.session_id ? 's:' + r.session_id : 't:' + r.tid;
          if (seenThreads.has(key)) continue;
          seenThreads.add(key);
          st.threads++;
          (st.byAgent[agent] ||= { threads: 0 }).threads++;
          if (r.folder_paths) st.projects.add(String(r.folder_paths).split('\n')[0]);
          const u = Math.max(t, Date.parse(r.updated_at) || 0);
          if (!st.first || t < st.first) st.first = t;
          if (u > st.last) st.last = u;
        }
      } catch (e) { notes.push(`Zed sidebar_threads unreadable: ${e.message}`); }
      finally { db.close(); }
    }
  }
  if (!st.found) return null;
  if (sessions.size) notes.push('External agent threads are matched by session id to the agent\'s own logs (verified for Codex).');
  if (st.native) notes.push(`${st.native} native Zed Agent threads in ${year} are counted by the zed collector, not here.`);
  return {
    sessions, cwdPrefixes: [], agentHomes: {}, servicePrompts: [],
    stats: {
      firstDay: st.first ? ymd(st.first) : null, lastDay: st.last ? ymd(st.last) : null,
      threads: st.threads, projects: st.projects.size, byAgent: st.byAgent,
    },
    notes,
  };
}
