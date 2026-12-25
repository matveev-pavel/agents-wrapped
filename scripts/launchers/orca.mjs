// Orca (stablyai/orca), an Electron app that runs agents in PTY terminals and in its own Chat UI.
// userData: $ORCA_USER_DATA_PATH, else <appSupport>/orca (macOS ~/Library/Application Support/orca, Linux ~/.config/orca,
// Windows %APPDATA%\orca); dev builds use orca-dev.
//   agent-session-domain.db (older: agent-session-journal.db) agent_session_records.record_json: provider,
//     providerHandleChain[].handle.nativeId (= Claude Code session / Codex thread / ACP id), accountHome {variable, path}
//   profiles/<id>/profile-state.db: JSON documents per domain (repos, settings, worktreeMeta, workspaceSession); some domains
//     are split into profile_state_document_parts, which win while parts_meta.legacy_revision == documents.revision
//   agent-hooks/agent-identities.db provider_links(agent, provider_session_id, orca_session_id): every agent Orca launched
//     (terminal TUI and chat), identities.created_at — the main link on a live 1.4.313 install
//   terminal-pane-accounts.json(+.jsonl): PTY pane → provider, accountId, sessionId
//   claude-profiles/<acct>/home, codex-accounts/<acct>/home, codex-runtime-home/home, managed-data-accounts/opencode/<acct>/data:
//     per-account agent homes (Orca sets CLAUDE_CONFIG_DIR / CODEX_HOME / XDG_DATA_HOME) → agentHomes
//   agy-sessions/<slot> (older: antigravity-agy-chat): Antigravity CLI data dirs → agentHomes.antigravity
//   orca-stats.json: all-time totals (agents spawned, agent time, PRs); orca-usage-worktree-history.json: every worktree seen
// Worktrees default to ~/orca/workspaces (settings.workspaceDir, repo.worktreeBasePath).
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Split } from '../lib/via.mjs';
import { openDb } from '../lib/io.mjs';
import { collectorIds } from '../lib/ctx.mjs';
import { Span, addSession, agentId, expandHome, labelFromId, listDir, parseJson, readJsonFile, safeAll, tableSet, yearRange, ranTools } from './_util.mjs';

export const id = 'orca';
export const label = 'Orca';

const known = new Set(collectorIds());
const agentOf = p => agentId(p) || String(p || 'unknown');
const sha = s => createHash('sha256').update(s, 'utf8').digest('hex');

function userDataDirs(P) {
  const c = [];
  if (P.env.ORCA_USER_DATA_PATH) c.push(path.resolve(P.env.ORCA_USER_DATA_PATH));
  for (const n of ['orca', 'Orca', 'orca-dev']) c.push(path.join(P.appSupport, n));
  if (P.env.ORCA_DEV_USER_DATA_PATH) c.push(path.resolve(P.env.ORCA_DEV_USER_DATA_PATH));
  // 'orca' and 'Orca' are one folder on case-insensitive disks (macOS, Windows)
  const seen = new Set();
  const uniq = P.existing(c).filter(d => { let k = d; try { k = fs.realpathSync.native(d); } catch {} if (!P.isLinux) k = k.toLowerCase(); return !seen.has(k) && seen.add(k); });
  return uniq.filter(d => ['orca-profile-index.json', 'profiles', 'agent-session-domain.db', 'agent-session-journal.db', 'orca-stats.json', 'orca-data.json']
    .some(f => P.exists(path.join(d, f))));
}

// One PersistedState domain from profile-state.db, reassembled from its parts when they are authoritative.
function readDomain(db, domain) {
  let doc; try { doc = db.get('select payload, revision from profile_state_documents where domain = ?', domain); } catch { return undefined; }
  let meta; try { meta = db.get('select content_hash, legacy_revision from profile_state_document_parts_meta where domain = ?', domain); } catch {}
  const fromDoc = () => (doc ? parseJson(doc.payload) : undefined);
  if (!meta || !doc || meta.legacy_revision !== doc.revision) return fromDoc();
  let root;
  try {
    for (const r of db.all('select part_key, payload from profile_state_document_parts where domain = ? order by ordinal', domain)) {
      const keys = JSON.parse(r.part_key), val = JSON.parse(r.payload);
      if (!keys.length) { root = val; continue; }
      root ??= {};
      let cur = root;
      for (const k of keys.slice(0, -1)) cur = cur[k] ??= {};
      cur[keys.at(-1)] = val;
    }
  } catch { return fromDoc(); }
  if (root === undefined || sha(JSON.stringify(root)) !== meta.content_hash) return root ?? fromDoc();
  return root;
}

async function profileStates(ud, P, notes) {
  const index = readJsonFile(path.join(ud, 'orca-profile-index.json'), null);
  const ids = new Set([...(index?.profiles || []).map(p => p.id), ...listDir(path.join(ud, 'profiles')).filter(e => e.isDirectory()).map(e => e.name)]);
  const out = [];
  for (const pid of ids) {
    const file = path.join(ud, 'profiles', pid, 'profile-state.db');
    if (!P.exists(file)) continue;
    const db = await openDb(file);
    if (!db) { notes.push(`Orca profile ${pid}: profile-state.db could not be opened`); continue; }
    try {
      if (!tableSet(db).has('profile_state_documents')) { notes.push(`Orca profile ${pid}: unknown profile-state.db layout`); continue; }
      const st = {};
      for (const d of ['repos', 'settings', 'worktreeMeta', 'workspaceSession', 'workspaceSessionsByHostId']) st[d] = readDomain(db, d);
      out.push(st);
    } finally { db.close(); }
  }
  if (!out.length) { // builds before 1.4.214 kept everything in orca-data.json
    const legacy = readJsonFile(path.join(ud, 'orca-data.json'), null);
    if (legacy) out.push(legacy);
  }
  return out;
}

// terminal-pane-accounts.json snapshot + .jsonl journal of the same generation
function panes(ud) {
  const snap = readJsonFile(path.join(ud, 'terminal-pane-accounts.json'), null);
  const m = new Map(Object.entries(snap?.panes || {}));
  if (snap) {
    let txt = ''; try { txt = fs.readFileSync(path.join(ud, 'terminal-pane-accounts.jsonl'), 'utf8'); } catch {}
    for (const line of txt.split('\n')) {
      if (!line.trim()) continue;
      try { const [gen, changes] = JSON.parse(line); if (gen !== snap.generation) continue; for (const [k, r] of changes) r ? m.set(k, r) : m.delete(k); } catch {}
    }
  }
  return [...m.values()];
}

function accountHomes(ud, P) {
  const homes = {};
  const add = (agent, dirs) => { const ex = P.existing(dirs); if (ex.length) (homes[agent] ||= []).push(...ex.filter(d => !homes[agent].includes(d))); };
  const sub = (...p) => listDir(path.join(ud, ...p)).filter(e => e.isDirectory()).map(e => path.join(ud, ...p, e.name));
  add('claude', sub('claude-profiles').map(d => path.join(d, 'home')));
  const observed = readJsonFile(path.join(ud, 'claude-observed-config-dirs.json'), null);
  const obs = Array.isArray(observed) ? observed : Array.isArray(observed?.dirs) ? observed.dirs : Object.keys(observed?.dirs || {});
  add('claude', obs.filter(d => typeof d === 'string').map(d => expandHome(d, P.home)));
  add('codex', [...sub('codex-accounts').map(d => path.join(d, 'home')), path.join(ud, 'codex-runtime-home', 'home')]);
  add('opencode', sub('managed-data-accounts', 'opencode').map(d => path.join(d, 'data', 'opencode')));
  return homes;
}

const chainIds = rec => (Array.isArray(rec?.providerHandleChain) ? rec.providerHandleChain : [])
  .map(l => l?.handle?.nativeId ?? l?.handle?.sessionId ?? l?.handle?.threadId).filter(Boolean);

async function chatRecords(ud, P, notes) {
  const file = P.first(path.join(ud, 'agent-session-domain.db'), path.join(ud, 'agent-session-journal.db'));
  if (!file) return { file: null, records: [] };
  const db = await openDb(file);
  if (!db) { notes.push(`Orca ${path.basename(file)} could not be opened`); return { file, records: [] }; }
  try {
    if (!tableSet(db).has('agent_session_records')) { notes.push(`Orca ${path.basename(file)}: no agent_session_records table`); return { file, records: [] }; }
    return { file, records: safeAll(db, notes, 'Orca chats', 'select session_id, record_json from agent_session_records').map(r => parseJson(r.record_json)).filter(Boolean) };
  } finally { db.close(); }
}

export async function load(ctx) {
  const { paths: P, year } = ctx;
  const uds = userDataDirs(P);
  if (!uds.length) return null;
  const [y0, y1] = yearRange(year);
  const sessions = new Map(), notes = [], cwdPrefixes = new Set(), agentHomes = {};
  const span = new Span(year);
  const st = { threads: 0, agentSessions: 0, ptySessions: 0, projects: 0, worktrees: 0 }; // threads: Chat UI chats; agentSessions: launches in agent-identities.db
  const byAgent = {}, lifetime = { agentsSpawned: 0, agentTimeHours: 0, prsCreated: 0 };
  for (const ud of uds) {
    for (const [a, dirs] of Object.entries(accountHomes(ud, P))) (agentHomes[a] ||= []).push(...dirs);
    const repoRoots = new Set();
    const worktreePaths = new Set();
    for (const s of await profileStates(ud, P, notes)) {
      const repos = Array.isArray(s.repos) ? s.repos : [];
      for (const r of repos) { if (r?.path) repoRoots.add(path.resolve(r.path)); if (r?.worktreeBasePath) cwdPrefixes.add(expandHome(r.worktreeBasePath, P.home)); }
      st.projects += repos.length;
      cwdPrefixes.add(expandHome(s.settings?.workspaceDir, P.home) || P.join('orca', 'workspaces'));
      for (const [key, m] of Object.entries(s.worktreeMeta || {})) {
        const wt = key.split('::')[1];
        if (wt && !wt.startsWith('workspace:')) worktreePaths.add(wt);
        for (const prior of m?.priorWorktreeIds || []) { const p = String(prior).split('::')[1]; if (p) worktreePaths.add(p); }
        const created = m?.orcaCreatedAt ?? m?.createdAt;
        if (m?.orcaCreatedAt && created >= y0 && created < y1) { st.worktrees++; span.add(created); }
      }
      const wss = [s.workspaceSession, ...Object.values(s.workspaceSessionsByHostId || {})].filter(Boolean);
      for (const ws of wss) for (const r of Object.values(ws.sleepingAgentSessionsByPaneKey || {})) {
        const sid = r?.providerSession?.id; if (!sid) continue;
        addSession(sessions, sid, { agent: agentOf(r.agent), threadId: r.paneKey || null, child: false });
        if (r.capturedAt >= y0 && r.capturedAt < y1) st.ptySessions++;
      }
    }
    for (const w of readJsonFile(path.join(ud, 'orca-usage-worktree-history.json'), {})?.worktrees || []) {
      const p = String(Array.isArray(w) ? w[0] : w?.id || '').split('::')[1];
      if (p) worktreePaths.add(p);
    }
    // a repo's own checkout is also a "worktree" in Orca, but sessions there may be direct: not a prefix
    for (const p of worktreePaths) if (!repoRoots.has(path.resolve(p))) cwdPrefixes.add(p);

    // Agents launched by Orca (terminal and chat): hook registry agent-hooks/agent-identities.db (seen in Orca 1.4.313)
    const idFile = path.join(ud, 'agent-hooks', 'agent-identities.db');
    if (P.exists(idFile)) {
      const db = await openDb(idFile);
      if (!db) notes.push('Orca agent-identities.db could not be opened');
      else try {
        const T = tableSet(db);
        if (!T.has('provider_links')) notes.push('Orca agent-identities.db has no provider_links table (unknown version)');
        else {
          const created = new Map(T.has('identities') ? safeAll(db, notes, 'Orca identities', 'select orca_session_id as id, created_at as at from identities').map(r => [r.id, r.at]) : []);
          const seenOrca = new Set();
          for (const r of safeAll(db, notes, 'Orca provider links', 'select agent, provider_session_id as sid, orca_session_id as oid from provider_links where provider_session_id is not null')) {
            const agent = agentOf(r.agent);
            addSession(sessions, r.sid, { agent, threadId: r.oid, child: false });
            const at = created.get(r.oid);
            if (r.oid && !seenOrca.has(r.oid) && at >= y0 && at < y1) { seenOrca.add(r.oid); st.agentSessions++; span.add(at); (byAgent[agent] ||= { threads: 0 }).threads++; }
          }
        }
      } finally { db.close(); }
    }
    for (const pane of panes(ud)) if (pane?.sessionId) addSession(sessions, pane.sessionId, { agent: agentOf(pane.provider), threadId: pane.paneKey || null, child: false });

    const { records } = await chatRecords(ud, P, notes);
    for (const rec of records) {
      const agent = agentOf(rec.provider || rec.providerHandleChain?.at?.(-1)?.handle?.agent);
      for (const nid of chainIds(rec)) addSession(sessions, nid, { agent, threadId: rec.sessionId, child: false });
      const home = rec.accountHome?.path && expandHome(rec.accountHome.path, P.home);
      const v = rec.accountHome?.variable;
      const homeAgent = v === 'CLAUDE_CONFIG_DIR' ? 'claude' : v === 'CODEX_HOME' ? 'codex' : null;
      if (homeAgent && home && P.exists(home)) (agentHomes[homeAgent] ||= []).push(home);
      const created = rec.createdAt, last = rec.lastTurn?.at ?? rec.updatedAt;
      if ((created >= y0 && created < y1) || (last >= y0 && last < y1)) {
        st.threads++; span.add(created); span.add(last);
        (byAgent[agent] ||= { threads: 0 }).threads++;
      }
    }
    const stats = readJsonFile(path.join(ud, 'orca-stats.json'), null)?.aggregates;
    if (stats) {
      lifetime.agentsSpawned += stats.totalAgentsSpawned || 0;
      lifetime.agentTimeHours += Math.round((stats.totalAgentTimeMs || 0) / 36e5);
      lifetime.prsCreated += stats.totalPRsCreated || 0;
    }
    // Orca runs `agy` with a data dir per slot: <userData>/agy-sessions/<slot>/conversations (older builds: antigravity-agy-chat).
    for (const dir of P.existing([path.join(ud, 'agy-sessions'), path.join(ud, 'antigravity-agy-chat')])) {
      const slots = listDir(dir).filter(e => e.isDirectory()).map(e => path.join(dir, e.name));
      (agentHomes.antigravity ||= []).push(...(slots.length ? slots : [dir]));
    }
  }
  for (const a of Object.keys(agentHomes)) agentHomes[a] = [...new Set(agentHomes[a])];
  if (lifetime.agentsSpawned) notes.push('agentsSpawned, agentTimeHours and prsCreated come from orca-stats.json and cover all time, not one year.');
  return {
    sessions,
    cwdPrefixes: [...cwdPrefixes].filter(Boolean),
    agentHomes,
    stats: { firstDay: span.firstDay, lastDay: span.lastDay, ...st, byAgent, ...lifetime },
    notes,
  };
}

// ---------- collect(): Chat UI conversations with an agent that has no collector of its own (journal_items) ----------
const blocksText = blocks => (Array.isArray(blocks) ? blocks.filter(b => b?.type === 'text').map(b => b.text || '').join('\n') : '');

export async function collect(ctx) {
  const { paths: P, year } = ctx;
  const [y0, y1] = yearRange(year);
  const splits = new Map(), notes = [];
  for (const ud of userDataDirs(P)) {
    const file = P.first(path.join(ud, 'agent-session-domain.db'));
    if (!file) continue;
    const db = await openDb(file); if (!db) continue;
    try {
      const T = tableSet(db);
      if (!T.has('agent_session_records') || !T.has('journal_items')) continue;
      for (const row of safeAll(db, notes, 'Orca chats', 'select session_id, record_json from agent_session_records')) {
        const rec = parseJson(row.record_json); if (!rec) continue;
        const agent = agentOf(rec.provider);
        if (known.has(agent)) continue;
        let split = splits.get(agent); if (!split) splits.set(agent, split = new Split(ctx));
        const s = split.session({ id: row.session_id, cwd: rec.launchDirectory || null, entry: 'orca', via: id });
        for (const it of db.iterate('select payload_json from journal_items where session_id = ? order by ordinal', row.session_id)) {
          const item = parseJson(it.payload_json), b = item?.body, ts = item?.observedAt;
          if (!b || !(ts >= y0 && ts < y1)) continue;
          if (b.kind === 'message' && b.role === 'user') s.prompt(ts, blocksText(b.blocks));
          else if (b.kind === 'message' && b.role === 'assistant') s.reply(ts, b.model || b.contextUsage?.model || agent, blocksText(b.blocks));
          else if (b.kind === 'tool-call') s.tool(ts, b.toolName || b.name || 'tool', {});
          else s.event(ts);
        }
        s.end();
      }
    } finally { db.close(); }
  }
  const agents = [...splits].map(([agent, split]) => ({ agent, agentLabel: labelFromId(agent), parts: split.result() })).filter(a => ranTools(a.parts));
  if (!agents.length) return { parts: {}, notes };
  notes.push(`Read from Orca's chat journal (no agent collector): ${agents.map(a => a.agentLabel).join(', ')}. No token counts.`);
  return { ...agents[0], agents, notes };
}
