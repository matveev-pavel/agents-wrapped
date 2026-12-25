// bb (getbb.app), an agentic IDE. Data dir: $BB_DATA_DIR, else ~/.bb, ~/.bb-dev/<instance>, or any ~/.bb* dir
// that holds bb.db (custom names come from the daemon's BB_DATA_DIR, e.g. ~/.bb-work). One SQLite file, bb.db (WAL).
//   threads: one bb thread = one agent session (provider_id: claude-code, codex, acp-*, grok, kimi, glm, pi, …)
//   events:  thread/identity.provider_thread_id = the agent's own session id (Claude Code session, Codex thread, ACP id);
//            item/completed delegation.childRef = id of a Codex native subagent thread;
//            client/turn/requested = every input bb sent to the agent (human, other threads, bb itself).
// Agents started by bb write their usual logs, so load() only labels them; collect() reads bb.db for providers that
// have no collector of their own (ACP agents without local logs).
import path from 'node:path';
import { Split } from '../lib/via.mjs';
import { openDb } from '../lib/io.mjs';
import { collectorIds, importPlugin } from '../lib/ctx.mjs';
import { Span, addSession, columnSet, labelFromId, listDir, parseJson, safeAll, tableSet, yearRange } from './_util.mjs';

export const id = 'bb';
export const label = 'bb';

// bb provider id → collector id. Unknown acp-<name> → <name> if it is a collector id.
const PROVIDER_AGENT = {
  'claude-code': 'claude', codex: 'codex', 'acp-agy': 'antigravity', 'acp-antigravity': 'antigravity',
  grok: 'grok', 'acp-grok': 'grok', kimi: 'kimi', 'acp-kimi': 'kimi', glm: 'opencode', 'acp-opencode': 'opencode',
  pi: 'pi', 'acp-pi': 'pi', gemini: 'gemini', 'acp-gemini': 'gemini', 'acp-qwen': 'qwen', 'acp-goose': 'goose',
  'acp-cursor': 'cursor', 'acp-copilot': 'copilot', 'acp-kiro': 'kiro', 'acp-droid': 'droid', 'acp-amp': 'amp',
};
const known = new Set(collectorIds());
const agentOf = provider => PROVIDER_AGENT[provider] || (known.has(String(provider).replace(/^acp-/, '')) ? String(provider).replace(/^acp-/, '') : provider);
const hasCollector = provider => known.has(agentOf(provider));
// Collectors built on Split report the id of every session they read (parts[].ids), so a bb thread whose agent
// sessions are not among the found ids has no agent log anywhere. Windsurf reports no ids: its threads are never re-read.
const NO_IDS = new Set(['windsurf']);
const reportsIds = provider => hasCollector(provider) && !NO_IDS.has(agentOf(provider));

// Text bb itself puts into the agent's input as if a user typed it (found in client/turn/requested of real bb.db:
// initiator system/agent or plugin spawns). Agent logs record them as user messages.
export const SERVICE = [
  /^\[bb message from thread:/i,                       // another thread's `bb thread tell`
  /^\[bb system\]/i,                                   // child finished, folder moved, …
  /^\[BB workflow\b/i,                                 // workflow step prompt / "workflow finished"
  /^\[bb automation\b/i,                               // scheduled automation run
  /^Your earlier AskUserQuestion tool call has finished/, // answer relayed after a restart
  /^Please continue\.?\s*$/,                           // provider-retry resume
  /^Replying to this earlier message in the conversation/, // side-chat opener
];
const isService = t => SERVICE.some(r => r.test(String(t || '').trimStart()));

// Data dirs with a bb.db, plus dirs that only hold bb worktrees/workspaces (remote "machine" dirs).
function locate(P) {
  const cands = [];
  if (P.env.BB_DATA_DIR) cands.push(path.resolve(P.env.BB_DATA_DIR));
  cands.push(P.join('.bb'));
  for (const e of listDir(P.join('.bb-dev'))) if (e.isDirectory()) cands.push(P.join('.bb-dev', e.name));
  for (const e of listDir(P.home)) if (e.isDirectory() && /^\.bb([-_][\w.-]+)?$/.test(e.name) && e.name !== '.bb-dev' && e.name !== '.bb-machines') cands.push(P.join(e.name));
  const machines = listDir(P.join('.bb-machines')).filter(e => e.isDirectory()).map(e => P.join('.bb-machines', e.name));
  const dirs = P.existing(cands);
  const dbs = dirs.filter(d => P.exists(path.join(d, 'bb.db')));
  const marker = d => ['bb.db', 'host-id', 'thread-storage', 'daemon.lock', 'bb-app-runtime.json'].some(f => P.exists(path.join(d, f)));
  const roots = P.existing([...dirs.filter(marker), ...machines]);
  return { dbs, roots };
}

// Not started by a person: an agent's sub-thread, a workflow step, a run of an automation. A side chat is opened by hand.
const childOf = t => (!!t.parent_thread_id && !/^(user|human|manual|fork)$/i.test(t.origin_kind || '')) || ['workflows', 'automations'].includes(t.origin_plugin_id);

function readThreads(db, notes) {
  const tc = columnSet(db, 'threads');
  if (!tc.has('id') || !tc.has('provider_id')) { notes.push('bb.db: threads table missing or unknown layout'); return []; }
  const col = (c, alias = c) => (tc.has(c) ? `t.${c}` : 'null') + ` as ${alias}`;
  const projects = tableSet(db).has('projects');
  return safeAll(db, notes, 'bb.db threads', `select t.id, t.provider_id, ${col('parent_thread_id')}, ${col('origin_kind')},
      ${col('origin_plugin_id')}, ${col('project_id')}, ${col('model_override')}, ${col('created_at')}
      ${projects && tc.has('project_id') ? ', p.name as project from threads t left join projects p on p.id = t.project_id' : ', null as project from threads t'}`);
}

export async function load(ctx) {
  const { paths: P, year } = ctx;
  const { dbs, roots } = locate(P);
  if (!dbs.length && !roots.length) return null;
  const [y0, y1] = yearRange(year);
  const sessions = new Map(), notes = [];
  const span = new Span(year);
  const st = { threads: 0, childThreads: 0, interThreadMessages: 0, workflowThreads: 0, automationThreads: 0, sideChats: 0 };
  const projects = new Set(), byAgent = {}, byProvider = {};
  const cwdPrefixes = new Set();
  // a copy of a data dir repeats thread, project and event ids: each counts once
  const countedThreads = new Set(), countedRequests = new Set();

  for (const root of roots) {
    cwdPrefixes.add(path.join(root, 'plugins', 'environment-git-worktree', 'host-data', 'worktrees'));
    cwdPrefixes.add(path.join(root, 'plugins', 'environment-personal-workspace', 'host-data', 'workspaces'));
    cwdPrefixes.add(path.join(root, 'thread-storage'));
    cwdPrefixes.add(root); // bb's own service sessions (titles, suggestions) run inside the data dir
  }

  for (const dir of dbs) {
    const db = await openDb(path.join(dir, 'bb.db'));
    if (!db) { notes.push(`${path.basename(dir)}/bb.db could not be opened`); continue; }
    try {
      const tables = tableSet(db);
      if (!tables.has('threads') || !tables.has('events')) { notes.push(`${path.basename(dir)}/bb.db: no threads/events tables`); continue; }
      const threads = new Map(readThreads(db, notes).map(t => [t.id, t]));
      // live worktree/workspace paths outside the data dir (custom locations)
      if (tables.has('environments') && columnSet(db, 'environments').has('environment_provider_id')) {
        for (const r of safeAll(db, notes, 'bb.db environments', `select path from environments where path is not null and environment_provider_id in ('git-worktree', 'personal-workspace')`)) {
          if (roots.some(rt => r.path.startsWith(rt + path.sep))) continue;
          const machine = r.path.match(/^(.*[\\/]\.bb-machines[\\/][^\\/]+)[\\/]/); // remote machine dir of another host
          cwdPrefixes.add(machine ? machine[1] : r.path);
        }
      }
      for (const r of safeAll(db, notes, 'bb.db identities', `select provider_thread_id as sid, thread_id as tid from events where type = 'thread/identity' and provider_thread_id is not null`)) {
        const t = threads.get(r.tid); if (!t) continue;
        addSession(sessions, r.sid, { agent: agentOf(t.provider_id), threadId: t.id, provider: t.provider_id, child: childOf(t) });
      }
      // Codex native subagents: their own rollout ids live only in the parent's delegation item.
      for (const r of safeAll(db, notes, 'bb.db delegations', `select thread_id as tid, json_extract(data, '$.item.childRef') as ref from events
          where thread_id in (select id from threads) and type = 'item/completed' and item_kind = 'delegation'`)) {
        const t = threads.get(r.tid);
        if (!t || !r.ref || /^toolu_/.test(r.ref)) continue; // Claude Code reports tool_use ids, not sessions
        addSession(sessions, r.ref, { agent: agentOf(t.provider_id), threadId: t.id, provider: t.provider_id, child: true });
      }
      // Activity in the year: every input bb sent (human, agent, system).
      const active = new Set();
      for (const r of safeAll(db, notes, 'bb.db requests', `select ${columnSet(db, 'events').has('id') ? 'id' : 'null as id'}, thread_id as tid, created_at as at, json_extract(data, '$.senderThreadId') as sender,
          substr(json_extract(data, '$.input[0].text'), 1, 40) as head from events
          where thread_id in (select id from threads) and type = 'client/turn/requested' and created_at >= ? and created_at < ?`, y0, y1)) {
        active.add(r.tid); span.add(r.at);
        if (r.id != null) { if (countedRequests.has(r.id)) continue; countedRequests.add(r.id); }
        if (r.sender || /^\s*\[bb message from thread:/i.test(r.head || '')) st.interThreadMessages++;
      }
      for (const tid of active) {
        const t = threads.get(tid); if (!t || countedThreads.has(tid)) continue;
        countedThreads.add(tid);
        const child = childOf(t), agent = agentOf(t.provider_id);
        st[child ? 'childThreads' : 'threads']++;
        if (t.project_id) projects.add(String(t.project_id));
        if (t.origin_plugin_id === 'workflows') st.workflowThreads++;
        if (t.origin_plugin_id === 'automations') st.automationThreads++;
        if (t.origin_kind === 'fork') st.sideChats++;
        const a = (byAgent[agent] ||= { threads: 0, childThreads: 0 });
        a[child ? 'childThreads' : 'threads']++;
        byProvider[t.provider_id] = (byProvider[t.provider_id] || 0) + 1;
      }
    } finally { db.close(); }
  }
  if (dbs.length > 1) notes.push(`${dbs.length} bb data dirs with bb.db: ${dbs.map(d => path.basename(d)).join(', ')}`);
  const noLogs = Object.keys(byProvider).filter(p => !hasCollector(p));
  if (noLogs.length) notes.push(`bb providers without an agent collector, read from bb.db: ${noLogs.join(', ')}`);
  return {
    sessions,
    cwdPrefixes: [...cwdPrefixes],
    servicePrompts: SERVICE,
    prefixSessionsAreChild: true, // in bb's folders a session that is not a bb thread is an agent's run (codex exec, review, titles)
    stats: { firstDay: span.firstDay, lastDay: span.lastDay, ...st, projects: projects.size, byAgent, byProvider },
    notes,
  };
}

// ---------- collect(): ACP providers with no agent collector (their only record is bb.db) ----------

const TOOL_KIND = {
  commandExecution: 'Bash', fileChange: 'Edit', fileRead: 'Read', search: 'Grep', webSearch: 'WebSearch',
  webFetch: 'WebFetch', delegation: 'Agent', imageGeneration: 'imageGeneration', imageView: 'imageView',
};
const TOOL_NAMES = {
  bash: 'Bash', shell: 'Bash', exec_command: 'Bash', read: 'Read', write: 'Write', edit: 'Edit', apply_patch: 'Edit',
  grep: 'Grep', glob: 'Glob', ls: 'LS', web_search: 'WebSearch', websearch: 'WebSearch', web_fetch: 'WebFetch',
  webfetch: 'WebFetch', agent: 'Agent', task: 'Agent', skill: 'Skill', todowrite: 'TodoWrite',
};
const TOKENS = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning'];

const inputText = input => typeof input === 'string' ? input.trim()
  : Array.isArray(input) ? input.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n').trim() : '';
const pickModel = m => (typeof m === 'string' && m.trim() && !['default', 'auto', 'acp-default'].includes(m.trim()) ? m.trim() : null);

// Cumulative usage snapshot → { input (uncached), output, cacheRead, cacheWrite, reasoning }.
function tokenTotal(raw) {
  const t = parseJson(raw);
  if (!t || !Number.isFinite(t.outputTokens)) return null;
  const input = t.inputTokens ?? 0, output = t.outputTokens, cacheWrite = t.cacheWriteInputTokens ?? 0;
  const cacheRead = t.cacheReadInputTokens ?? Math.max(0, (t.cachedInputTokens ?? 0) - cacheWrite);
  // OpenAI-style snapshots include cached input in inputTokens (total = input + output).
  const inclusive = cacheRead + cacheWrite > 0 && t.totalTokens === input + output;
  return { input: inclusive ? Math.max(0, input - cacheRead - cacheWrite) : input, output, cacheRead, cacheWrite, reasoning: t.reasoningOutputTokens ?? 0 };
}

function addedLines(c) {
  if (c?.kind === 'delete' || typeof c?.diff !== 'string' || !c.diff) return 0;
  const lines = c.diff.trimEnd().split('\n');
  if (lines.some(l => l.startsWith('+') || l.startsWith('@@'))) return lines.filter(l => l.startsWith('+') && !l.startsWith('+++ ')).length;
  return c.kind === 'add' ? lines.length : 0;
}

function toolOf(kind, payload) {
  if (kind === 'toolCall') {
    const it = parseJson(payload) || {};
    const tool = it.tool ?? 'toolCall';
    const name = tool.startsWith('mcp__') ? tool : it.server ? `mcp__${it.server}__${tool}` : TOOL_NAMES[tool.toLowerCase()] ?? tool;
    return { name, input: parseJson(it.args, {}) || {} };
  }
  const name = TOOL_KIND[kind];
  if (kind === 'commandExecution') return { name, input: { command: payload } };
  if (kind === 'fileRead') return { name, input: { file_path: payload } };
  if (kind === 'fileChange') {
    const files = Array.isArray(parseJson(payload)) ? parseJson(payload) : [];
    return { name, input: { file_paths: files.map(c => c?.path).filter(Boolean), lines: files.reduce((n, c) => n + addedLines(c), 0) } };
  }
  return { name, input: {} };
}

const EVENTS = `select sequence, type, item_kind, item_id, turn_id, provider_thread_id, created_at,
  case
    when type = 'thread/tokenUsage/updated' then json_extract(data, '$.tokenUsage.total')
    when type = 'turn/completed' then json_extract(data, '$.status')
    when type = 'item/completed' and item_kind = 'agentMessage' then json_extract(data, '$.item.text')
    when type in ('item/started', 'item/completed') then case item_kind
      when 'commandExecution' then json_extract(data, '$.item.command')
      when 'fileChange' then json_extract(data, '$.item.changes')
      when 'fileRead' then json_extract(data, '$.item.path')
      when 'toolCall' then json_object('tool', json_extract(data, '$.item.tool'), 'server', json_extract(data, '$.item.server'), 'args', json_extract(data, '$.item.arguments'))
    end
  end as payload
  from events where thread_id = ? and created_at < ? order by sequence`;

// Which agent session each event of a thread belongs to. → Map sequence → provider_thread_id (absent: not known).
// Most events carry it; an event of a turn without it takes the session of its turn (turn_id); an input bb sent
// (client/turn/requested, no id, no turn) belongs to the turn whose turn/input/accepted names its requestId. Inputs
// that never got such a link (an older bb, a request that was never accepted) are left out: guessing by the next
// event could give a prompt of a session already found in the agent logs to another one.
function eventOwners(db, tid, y1) {
  const rows = db.all(`select sequence, type, turn_id, provider_thread_id as sid,
      case type when 'client/turn/requested' then json_extract(data, '$.requestId') when 'turn/input/accepted' then json_extract(data, '$.clientRequestId') end as req
      from events where thread_id = ? and created_at < ? order by sequence`, tid, y1);
  const byTurn = new Map(), byRequest = new Map();
  for (const r of rows) {
    if (r.sid == null) continue;
    if (r.turn_id != null && !byTurn.has(r.turn_id)) byTurn.set(r.turn_id, r.sid);
    if (r.type === 'turn/input/accepted' && r.req != null) byRequest.set(r.req, r.sid);
  }
  const owner = new Map();
  for (const r of rows) {
    const sid = r.sid ?? (r.turn_id != null ? byTurn.get(r.turn_id) : r.type === 'client/turn/requested' && r.req != null ? byRequest.get(r.req) : null);
    if (sid != null) owner.set(r.sequence, sid);
  }
  return owner;
}

// only: Set of agent session ids to read (the thread's other sessions are in agent logs); null reads the whole thread.
function scanThread(db, split, t, y0, y1, only = null) {
  const child = childOf(t);
  const owners = only && eventOwners(db, t.id, y1);
  const keep = seq => !owners || (owners.has(seq) && only.has(String(owners.get(seq))));
  let model = pickModel(t.model_override);
  const timeline = new Map(), prompts = [], seen = new Set();
  for (const e of db.iterate(`select sequence, created_at, data from events where thread_id = ? and type = 'client/turn/requested' and created_at < ? order by sequence`, t.id, y1)) {
    const d = parseJson(e.data); if (!d) continue;
    const m = pickModel(d.execution?.model ?? d.model);
    if (m) { model ??= m; timeline.set(e.sequence, m); }
    if (d.requestId) { if (seen.has(d.requestId)) continue; seen.add(d.requestId); }
    if (e.created_at < y0 || child || !keep(e.sequence)) continue;
    const text = inputText(d.input);
    if (!text || d.senderThreadId || (d.initiator && d.initiator !== 'user') || isService(text)) continue;
    prompts.push({ ts: e.created_at, text });
  }
  const s = split.session({ id: t.id, project: t.project || null, entry: 'bb', isSub: child, via: 'bb' });
  model ??= t.provider_id;
  const tools = new Map(), replies = new Set(), latest = new Map();
  let pi = 0;
  const flush = ts => { while (pi < prompts.length && prompts[pi].ts <= ts) { const p = prompts[pi++]; s.prompt(p.ts, p.text); } };
  for (const e of db.iterate(EVENTS, t.id, y1)) {
    const ts = e.created_at;
    model = timeline.get(e.sequence) ?? model;
    if (!keep(e.sequence)) continue;
    const inYear = ts >= y0;
    if (inYear) {
      flush(ts);
      if (e.turn_id || e.type === 'client/turn/requested') s.event(ts);
      const key = e.item_id && `${e.turn_id}/${e.item_id}`;
      if (e.type === 'turn/completed' && e.payload === 'interrupted') s.interrupt(ts);
      if (e.type === 'item/completed' && e.item_kind === 'agentMessage' && !(key && replies.has(key))) {
        if (key) replies.add(key);
        s.reply(ts, model, e.payload ?? '');
      }
      if ((e.type === 'item/started' || e.type === 'item/completed') && (TOOL_KIND[e.item_kind] || e.item_kind === 'toolCall')) {
        const k = key ?? e.sequence, prev = tools.get(k);
        if (!prev || e.type === 'item/completed') {
          const { name, input } = toolOf(e.item_kind, e.payload);
          if (prev?.input.command && !input.command) input.command = prev.input.command;
          tools.set(k, { ts, name, input });
        }
      }
    }
    if (e.type !== 'thread/tokenUsage/updated') continue;
    const total = tokenTotal(e.payload); if (!total) continue;
    const k = e.provider_thread_id ?? t.id, prev = latest.get(k);
    latest.set(k, total); // deltas telescope to the last cumulative total per provider session
    if (!inYear) continue;
    const delta = Object.fromEntries(TOKENS.map(f => [f, Math.max(0, total[f] - (prev?.[f] ?? 0))]));
    if (TOKENS.some(f => delta[f])) s.usage(ts, model, delta);
  }
  flush(Infinity);
  for (const { ts, name, input } of tools.values()) s.tool(ts, name, input);
  s.end();
  return !!s.start;
}

// A copy of a bb data dir (~/.bb-copy next to ~/.bb) repeats its threads under the same thread ids: each thread is
// read from one data dir only, the one whose copy has the most events (then the highest event sequence; the first
// dir on a tie). → Map thread id → dir, only for threads found in more than one dir.
function pickThreadCopies(opened, notes) {
  const where = new Map();
  for (const o of opened) for (const t of o.threads) (where.get(t.id) || where.set(t.id, []).get(t.id)).push(o);
  const owner = new Map();
  for (const [tid, list] of where) {
    if (list.length < 2) continue;
    let best = null;
    for (const o of list) {
      const r = safeAll(o.db, notes, 'bb.db thread size', 'select count(*) as n, max(sequence) as seq from events where thread_id = ?', tid)[0] || {};
      const n = Number(r.n) || 0, seq = Number(r.seq) || 0;
      if (!best || n > best.n || (n === best.n && seq > best.seq)) best = { dir: o.dir, n, seq };
    }
    owner.set(tid, best.dir);
  }
  return owner;
}

export async function collect(ctx) {
  const { paths: P, year } = ctx;
  const { dbs } = locate(P);
  const [y0, y1] = yearRange(year);
  const found = ctx.foundSessionIds instanceof Set ? ctx.foundSessionIds : null;
  const splits = new Map(); // agent id → Split
  const notes = [], missing = {}, skipped = new Set();
  const opened = [];
  let copies = 0;
  try {
    for (const dir of dbs) {
      const db = await openDb(path.join(dir, 'bb.db'));
      if (!db) continue;
      if (!tableSet(db).has('events')) { db.close(); continue; }
      opened.push({ dir, db, threads: readThreads(db, notes) });
    }
    const owner = opened.length > 1 ? pickThreadCopies(opened, notes) : new Map();
    for (const { dir, db, threads } of opened) {
      // agent session ids of every thread (a thread that collectors found in agent logs is not read again)
      const ids = new Map();
      if (found) for (const r of safeAll(db, notes, 'bb.db identities', `select thread_id as tid, provider_thread_id as sid from events where type = 'thread/identity' and provider_thread_id is not null`)) {
        (ids.get(r.tid) || ids.set(r.tid, []).get(r.tid)).push(r.sid);
      }
      for (const t of threads) {
        let only = null;
        if (owner.has(t.id) && owner.get(t.id) !== dir) { copies++; continue; }
        if (t.created_at != null && t.created_at >= y1) continue;
        if (hasCollector(t.provider_id)) {
          // provider with a collector: only threads whose agent sessions the collectors did not find (logs gone or
          // elsewhere), decided thread by thread, so an agent whose logs are all gone is still filled in. A thread without
          // a recorded agent session id cannot be matched and is left to the collector. A thread that ran several agent
          // sessions is matched session by session: only the turns of the sessions the collectors did not find are read.
          const sids = new Set((ids.get(t.id) || []).map(String));
          if (!found || !sids.size) continue;
          if (!reportsIds(t.provider_id)) { skipped.add(agentOf(t.provider_id)); continue; }
          const gone = [...sids].filter(x => !found.has(x));
          if (!gone.length) continue;
          only = gone.length < sids.size ? new Set(gone) : null;
        }
        const agent = agentOf(t.provider_id);
        let split = splits.get(agent);
        if (!split) { split = new Split(ctx); splits.set(agent, split); }
        try { if (scanThread(db, split, t, y0, y1, only) && hasCollector(t.provider_id)) missing[agent] = (missing[agent] || 0) + 1; }
        catch (e) { notes.push(`bb.db thread scan failed: ${String(e.message).split('\n')[0]}`); }
      }
    }
  } finally { for (const o of opened) o.db.close(); }
  if (copies) notes.push(`${copies} bb threads found in more than one data dir were read once, from the most complete copy.`);
  const agents = [];
  for (const [agent, split] of splits) {
    const parts = split.result();
    if (!Object.keys(parts).length) continue;
    // any ACP chat can be a bb provider: one without a collector is an agent only if it ever ran a tool
    if (!known.has(agent) && !Object.values(parts).some(p => Object.keys(p.A.tools).length)) continue;
    const label = known.has(agent) ? (await importPlugin('collectors', agent).then(m => m.label, () => null)) || agent : labelFromId(agent);
    agents.push({ agent, agentLabel: label, parts });
  }
  if (skipped.size) notes.push(`No session ids reported by the ${[...skipped].join(', ')} collector(s): their bb threads were not checked for missing logs.`);
  if (!agents.length) return { parts: {}, notes };
  const only = agents.filter(a => !known.has(a.agent));
  if (only.length) notes.push(`Read from bb.db only (no agent collector): ${only.map(a => a.agentLabel).join(', ')}.`);
  const gaps = Object.entries(missing).map(([a, n]) => `${a} ${n}`);
  if (gaps.length) notes.push(`bb threads whose agent logs were not found, read from bb.db instead: ${gaps.join(', ')}.`);
  return { agents, notes };
}
