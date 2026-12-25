// Warp (terminal with the Warp / Oz agent). Agent conversations live in warp.sqlite:
//   macOS   ~/Library/Group Containers/2BBY89MBSN.dev.warp/Library/Application Support/dev.warp.Warp-Stable/warp.sqlite
//           (fallback ~/Library/Application Support/dev.warp.Warp-Stable/; Preview: dev.warp.Warp-Preview)
//   Linux   ${XDG_STATE_HOME:-~/.local/state}/warp-terminal/warp.sqlite   (warp-terminal-preview for Preview)
//   Windows %LOCALAPPDATA%\warp\Warp\data\warp.sqlite
//   warp-tui keeps a separate <same dir>/tui/warp.sqlite.
// Tables: agent_conversations (conversation_data JSON with cumulative usage), agent_tasks (Task protobuf: messages with
// timestamps, user queries, agent output, tool calls), ai_queries (prompt log, outlives evicted conversations).
// Warp keeps at most 200 conversations and 10,000 AI queries, so a year is often incomplete.
// Agents run INSIDE the Warp terminal (Claude Code, Codex, ...) keep their own logs and are counted by their collectors.
import fs from 'node:fs';
import path from 'node:path';
import { dataDays } from '../lib/agg.mjs';
import { Split } from '../lib/via.mjs';
import { openDb } from '../lib/io.mjs';
import { yearShare } from './_yearshare.mjs';

export const id = 'warp';
export const label = 'Warp';

const TEAM = '2BBY89MBSN.dev.warp';
const BUNDLES = ['dev.warp.Warp-Stable', 'dev.warp.Warp-Preview'];

// ---- minimal protobuf reader: Map<field number, values[]>; length-delimited values stay Buffers
function fields(buf) {
  const m = new Map();
  if (!buf) return m;
  buf = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  let i = 0;
  const varint = () => { let r = 0n, s = 0n; for (;;) { if (i >= buf.length) throw new Error('eof'); const b = buf[i++]; r |= BigInt(b & 0x7f) << s; if (!(b & 0x80)) break; s += 7n; } return r; };
  try {
    while (i < buf.length) {
      const k = Number(varint()), f = k >> 3, wt = k & 7;
      let v;
      if (wt === 0) v = varint();
      else if (wt === 2) { const n = Number(varint()); v = buf.subarray(i, i + n); i += n; }
      else if (wt === 1) { v = buf.subarray(i, i + 8); i += 8; }
      else if (wt === 5) { v = buf.subarray(i, i + 4); i += 4; }
      else break; // groups / unknown: stop, keep what we have
      let arr = m.get(f); if (!arr) m.set(f, arr = []); arr.push(v);
    }
  } catch { /* truncated message */ }
  return m;
}
const one = (m, f) => m.get(f)?.[0];
const str = (m, f) => { const v = one(m, f); return Buffer.isBuffer(v) ? v.toString('utf8') : undefined; };
const sub = (m, f) => (Buffer.isBuffer(one(m, f)) ? fields(one(m, f)) : null);
const tsMs = b => { if (!b) return 0; const t = fields(b); return Number(one(t, 1) ?? 0n) * 1000 + Math.floor(Number(one(t, 2) ?? 0n) / 1e6); };
const sqlUtc = s => (s ? Date.parse(String(s).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? '' : 'Z')) || 0 : 0);

// Message oneof (task.proto): 2 user_query, 3 agent_output, 4 tool_call, 5 tool_call_result, 9 system_query, 10 update_todos,
// 15 agent_reasoning, 19 web_search, 20 web_fetch, 23 invoke_skill, 25 model_used, 30 request_metadata
// ToolCall oneof: field number → canonical tool
const TOOL = {
  2: 'Bash', 3: 'SearchCodebase', 5: 'Read', 6: 'Edit', 9: 'Grep', 11: 'ReadMCPResource', 12: 'MCP', 13: 'WriteToShell',
  15: 'Glob', 19: 'Agent', 20: 'Read', 21: 'Edit', 22: 'Write', 23: 'ReadShellOutput', 24: 'UseComputer', 26: 'Skill',
  28: 'FetchConversation', 30: 'SendMessageToAgent', 32: 'AskUserQuestion', 34: 'UploadFileArtifact', 35: 'Agent', 36: 'WaitForEvents',
};
// UserQueryOrigin oneof: 1 warp_client, 2 external_platform (Slack, GitHub: a human elsewhere), 3 parent_agent, 4 agent_message_wake,
// 5 schedule, 6 automation, 7 public_api, 8 server_synthesized
const HUMAN_ORIGIN = new Set([1, 2]);

function recordTool(s, ts, tc) {
  const kind = [...tc.keys()].find(k => k !== 1 && TOOL[k]);
  if (!kind) { s.tool(ts, 'other'); return; }
  const body = sub(tc, kind) || new Map();
  switch (kind) {
    case 2: return s.tool(ts, 'Bash', { command: str(body, 1) });
    case 5: return s.tool(ts, 'Read', { file_paths: (body.get(1) || []).map(b => str(fields(b), 1)).filter(Boolean) });
    case 6: {
      const diffs = (body.get(2) || []).map(fields), news = (body.get(3) || []).map(fields), v4a = (body.get(5) || []).map(fields);
      if (diffs.length || v4a.length || !news.length) s.tool(ts, 'Edit', {
        file_paths: [...diffs, ...v4a].map(d => str(d, 1)).filter(Boolean),
        new_string: diffs.map(d => str(d, 3)).filter(x => x != null).join('\n') || undefined,
      });
      for (const n of news) s.tool(ts, 'Write', { file_path: str(n, 1), content: str(n, 2) });
      return;
    }
    case 12: return s.tool(ts, `mcp__${str(body, 3) || 'mcp'}__${str(body, 1) || 'tool'}`);
    case 19: case 35: return s.tool(ts, 'Agent', { subagent_type: kind === 35 ? 'run_agents' : 'subagent' });
    default: return s.tool(ts, TOOL[kind]);
  }
}

function warpFiles(P) {
  const dirs = [];
  if (P.isMac) {
    for (const b of BUNDLES) dirs.push(path.join(P.home, 'Library', 'Group Containers', TEAM, 'Library', 'Application Support', b), path.join(P.appSupport, b));
  } else if (P.isWin) dirs.push(path.join(P.localAppData, 'warp', 'Warp', 'data'), path.join(P.localAppData, 'warp', 'WarpPreview', 'data'));
  else dirs.push(path.join(P.xdgState, 'warp-terminal'), path.join(P.xdgState, 'warp-terminal-preview'));
  return dirs;
}

export async function collect(ctx) {
  const { year, paths: P } = ctx;
  const split = new Split(ctx);
  const inYear = ts => ts && new Date(ts).getFullYear() === year;
  const st = { dbs: 0, bad: 0, convs: 0, queries: 0, sessions: 0, evicted: 0, capped: false, blocked: false, denied: 0, totalsOnly: 0, crossYear: 0, copies: 0 };
  if (P.isMac) {
    const box = path.join(P.home, 'Library', 'Group Containers', TEAM);
    try { fs.readdirSync(box); } catch (e) { if (e.code === 'EPERM' || e.code === 'EACCES') st.blocked = true; }
  }
  const homes = ctx.homes('warp', warpFiles(P));
  const files = P.existing(homes.flatMap(h => [path.join(h, 'warp.sqlite'), path.join(h, 'tui', 'warp.sqlite')]));

  // The same conversation can sit in two databases (a launcher's copy of the data dir): keep the most recently
  // modified copy. Conversations of any database hide their evicted-prompt leftovers in all of them.
  const owner = new Map(), allConvIds = new Set(); // conversation id → { file, at }
  for (const file of files) {
    const db = await openDb(file);
    if (!db) continue;
    try {
      if (!db.tables().includes('agent_conversations')) continue;
      for (const r of db.all('select conversation_id, last_modified_at from agent_conversations')) {
        const cid = String(r.conversation_id), at = sqlUtc(r.last_modified_at), b = owner.get(cid);
        allConvIds.add(cid);
        if (b) st.copies++;
        if (!b || at > b.at) owner.set(cid, { file, at });
      }
    } catch {} finally { db.close(); }
  }
  const evictedSeen = new Set();

  for (const file of files) {
    const entry = path.basename(path.dirname(file)) === 'tui' ? 'cli' : 'desktop';
    const db = await openDb(file);
    if (!db) { if (st.blocked && file.includes(TEAM)) st.denied++; else st.bad++; continue; }
    st.dbs++;
    try {
      const tables = new Set(db.tables());
      const convIds = allConvIds;
      if (tables.has('agent_conversations')) {
        const rows = db.all('select conversation_id, conversation_data, last_modified_at from agent_conversations')
          .filter(r => (owner.get(String(r.conversation_id))?.file ?? file) === file);
        st.convs += rows.length;
        if (rows.length >= 200) st.capped = true;
        const qModel = new Map(), qCwd = new Map();
        if (tables.has('ai_queries')) for (const q of db.all('select conversation_id, model_id, working_directory from ai_queries order by id')) {
          if (q.model_id) qModel.set(q.conversation_id, q.model_id);
          if (q.working_directory && !qCwd.has(q.conversation_id)) qCwd.set(q.conversation_id, q.working_directory);
        }
        const convs = rows.map(r => { let d = {}; try { d = JSON.parse(r.conversation_data) || {}; } catch { st.bad++; } return { ...r, d }; });
        convs.sort((a, b) => (a.d.parent_conversation_id ? 1 : 0) - (b.d.parent_conversation_id ? 1 : 0));
        for (const c of convs) {
          const cid = String(c.conversation_id);
          convIds.add(cid);
          const parentId = c.d.parent_conversation_id || undefined;
          // the sqlite3 CLI fallback (db.cli) returns BLOBs as text: read the protobuf as hex there
          const tasks = !tables.has('agent_tasks') ? []
            : db.cli ? db.all('select task_id, hex(task) as hex from agent_tasks where conversation_id = ?', cid).map(t => ({ task_id: t.task_id, task: Buffer.from(String(t.hex || ''), 'hex') }))
            : db.all('select task_id, task from agent_tasks where conversation_id = ?', cid);
          // decode all messages first: the root task gives the session's cwd
          const decoded = tasks.map(t => {
            const tf = fields(t.task);
            const parentTask = str(sub(tf, 3) || new Map(), 1);
            return { taskId: str(tf, 1) || t.task_id, parentTask, msgs: (tf.get(5) || []).map(fields) };
          });
          let cwd = qCwd.get(cid);
          for (const t of decoded) for (const m of t.msgs) {
            const q = sub(m, 2); if (cwd || !q) continue;
            cwd = str(sub(sub(q, 2) || new Map(), 1) || new Map(), 1);
          }
          const u = c.d.conversation_usage_metadata || {};
          const lastAny = Math.max(0, ...decoded.flatMap(t => t.msgs.map(m => tsMs(one(m, 14)))));
          const active = decoded.some(t => t.msgs.some(m => inYear(tsMs(one(m, 14))))) || inYear(lastAny || sqlUtc(c.last_modified_at));
          if (!active) continue;
          let model = qModel.get(cid) || (u.token_usage || []).find(x => x?.model_id)?.model_id || 'unknown';
          const replyTimes = [], allTimes = [];
          const main = split.session({ id: cid, parentId, isSub: !!parentId, cwd, entry });
          for (const t of decoded.sort((a, b) => (a.parentTask ? 1 : 0) - (b.parentTask ? 1 : 0))) {
            // a task with a parent task is a subagent inside the conversation: its own (sub) session
            const s = t.parentTask ? split.session({ id: `${cid}/${t.taskId}`, parentId: cid, isSub: true, cwd, entry }) : main;
            for (const m of t.msgs) {
              const ts = tsMs(one(m, 14));
              if (ts) { allTimes.push(ts); if (m.has(3)) replyTimes.push(ts); }
              const mu = sub(m, 25);
              if (mu) { model = str(mu, 1) || model; }
              if (!inYear(ts)) continue;
              const q = sub(m, 2);
              if (q) {
                const origin = sub(q, 6);
                const o = origin ? [...origin.keys()][0] : 0;
                const text = str(q, 1);
                if ((!o || HUMAN_ORIGIN.has(o)) && text?.trim()) s.prompt(ts, text); else s.event(ts);
              } else if (m.has(3)) s.reply(ts, model, str(sub(m, 3), 1) || '');
              else if (m.has(4)) recordTool(s, ts, sub(m, 4));
              else if (m.has(10)) s.tool(ts, 'TodoWrite');
              else if (m.has(19)) s.tool(ts, 'WebSearch');
              else if (m.has(20)) s.tool(ts, 'WebFetch');
              else if (m.has(23)) s.tool(ts, 'Skill');
              else if (m.has(30)) { s.event(ts); if (Number(one(sub(m, 30), 4) ?? 0n) === 2) s.interrupt(ts); }
              else s.event(ts);
            }
            if (s !== main) s.end();
          }
          // cumulative usage for the whole conversation (replaced on every response, so read once). A conversation that
          // crosses New Year: the year gets the share of its replies (else of its messages) that fall inside it.
          const byModel = (u.token_usage || []).map(x => ({ model: x.model_id || model, total: (x.warp_tokens ?? x.total_tokens ?? 0) + (x.byok_tokens || 0) + (x.custom_endpoint_tokens || 0) })).filter(x => x.total > 0);
          const ys = yearShare(replyTimes.length ? replyTimes : allTimes, year) || yearShare([sqlUtc(c.last_modified_at)], year);
          if (ys?.crosses) st.crossYear++;
          if (ys?.share && byModel.length) {
            const ts = ys.at, part = n => Math.round((n || 0) * ys.share);
            const tc = u.total_charged_usage;
            const sum = byModel.reduce((a, x) => a + x.total, 0);
            if (tc && (tc.input_tokens || tc.output_tokens || tc.input_cache_read_tokens || tc.input_cache_write_tokens)) {
              // per-type split exists only for the whole conversation: share it out by each model's token total
              const keys = [['input', 'input_tokens'], ['output', 'output_tokens'], ['cacheRead', 'input_cache_read_tokens'], ['cacheWrite', 'input_cache_write_tokens']];
              const left = Object.fromEntries(keys.map(([k, src]) => [k, part(tc[src])]));
              byModel.forEach((x, i) => {
                const share = {};
                for (const [k, src] of keys) share[k] = i === byModel.length - 1 ? left[k] : Math.floor(part(tc[src]) * x.total / sum);
                for (const k in share) left[k] -= share[k];
                main.usage(ts, x.model, share);
              });
            } else {
              st.totalsOnly++;
              for (const x of byModel) main.usage(ts, x.model, { input: part(x.total) }); // no split by type: counted as input
            }
          }
          main.end();
          st.sessions++;
        }
      }
      // prompts of conversations Warp already evicted survive in ai_queries (no replies or tokens)
      if (tables.has('ai_queries')) {
        const n = db.get('select count(*) n from ai_queries')?.n || 0;
        st.queries += Number(n);
        if (n >= 10000) st.capped = true;
        const open = new Map();
        for (const q of db.iterate('select conversation_id, start_ts, input, working_directory from ai_queries order by id')) {
          const cid = String(q.conversation_id);
          if (convIds.has(cid)) continue;
          if (evictedSeen.has(cid) && !open.has(cid)) continue; // already counted from another database
          const ts = sqlUtc(q.start_ts);
          if (!inYear(ts)) continue;
          let items = []; try { items = JSON.parse(q.input) || []; } catch {}
          const text = (Array.isArray(items) ? items : []).map(x => x?.Query?.text).filter(t => typeof t === 'string').join('\n');
          let s = open.get(cid);
          if (!s) { s = split.session({ id: cid, cwd: q.working_directory || undefined, entry }); open.set(cid, s); evictedSeen.add(cid); st.evicted++; }
          if (text.trim()) s.prompt(ts, text); else s.event(ts); // AutoCodeDiffQuery and other automatic queries
        }
        for (const s of open.values()) s.end();
      }
    } catch (e) { st.bad++; ctx.log('read failed:', e.message); }
    finally { db.close(); }
  }

  const parts = split.result();
  const days = dataDays(parts);
  const notes = [];
  if (st.blocked && (st.denied || !files.length)) notes.push('macOS blocks access to Warp data (Group Containers): give the terminal Full Disk Access to include Warp.');
  else if (!files.length) notes.push('No Warp database found.');
  else if (!st.sessions && !st.evicted) notes.push(`No Warp agent conversations in ${year}.`);
  if (st.evicted) notes.push(`${st.evicted} older Warp conversations were evicted; only their prompts remain (no replies or tokens).`);
  if (st.totalsOnly) notes.push(`${st.totalsOnly} Warp conversations have token totals without an input/output split: counted as input.`);
  if (st.capped) notes.push('Warp keeps only the latest 200 agent conversations and 10,000 AI queries: earlier history is gone.');
  if (st.crossYear) notes.push(`${st.crossYear} Warp conversations cross a year boundary: their token totals are split by the share of replies in ${year}.`);
  if (st.copies) notes.push(`${st.copies} duplicate Warp conversation(s) in another database skipped (one copy per conversation id).`);
  if (st.bad) notes.push(`${st.bad} Warp records could not be read.`);
  return {
    parts,
    coverage: {
      firstDay: days[0] || null, logsFrom: st.capped ? days[0] || null : null,
      retention: { setting: 'Built into Warp: at most 200 agent conversations and 10,000 AI queries', howTo: 'Not configurable; Warp deletes the oldest conversations automatically.' },
    },
    notes,
  };
}
