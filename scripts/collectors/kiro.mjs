// Kiro (IDE and kiro-cli). Four storage generations can sit side by side:
//   G1  kiro-cli 1.x   data.sqlite3, table conversations    (key = cwd, ONE row per folder: a new chat overwrites the old one)
//   G2  kiro-cli 2.x   data.sqlite3, table conversations_v2 (key = cwd, one row per conversation)
//       data.sqlite3: macOS ~/Library/Application Support/kiro-cli, Linux ${XDG_DATA_HOME:-~/.local/share}/kiro-cli,
//                     Windows %APPDATA%\kiro-cli or %LOCALAPPDATA%\kiro-cli
//   G3  kiro-cli 2.x --classic    ~/.kiro/sessions/cli/<uuid>.json (header, per-turn metrics) + <uuid>.jsonl (events)
//   G4  kiro-cli 3.x and Kiro IDE ~/.kiro/sessions/<workspace hash>/sess_<id>/{session.json, messages.jsonl}
// (~/.kiro can be moved with KIRO_HOME.) Old IDE 0.x snapshots in globalStorage/kiro.kiroagent are not read.
// Kiro bills credits, not tokens: Auto mode writes zero token counts and the model id `auto`. Real token counts are used
// only when they are non-zero (G3); nothing is estimated. Never read auth_kv / state / history tables (credentials, shell history).
import fs from 'node:fs';
import path from 'node:path';
import { dataDays } from '../lib/agg.mjs';
import { Split } from '../lib/via.mjs';
import { openDb, readJson, readJsonl } from '../lib/io.mjs';

export const id = 'kiro';
export const label = 'Kiro';

const TOOLS = {
  execute_bash: 'Bash', execute_cmd: 'Bash', executeBash: 'Bash', runCommand: 'Bash', shell: 'Bash',
  fs_read: 'Read', readFile: 'Read', readFiles: 'Read', readMultipleFiles: 'Read', read: 'Read',
  fs_write: 'Write', writeFile: 'Write', fsWrite: 'Write', write: 'Write', create: 'Write',
  editFile: 'Edit', strReplace: 'Edit', str_replace: 'Edit', fsAppend: 'Edit', edit: 'Edit',
  grep: 'Grep', grepSearch: 'Grep', glob: 'Glob', fileSearch: 'Glob', listDirectory: 'LS', ls: 'LS',
  web_search: 'WebSearch', webSearch: 'WebSearch', web_fetch: 'WebFetch', webFetch: 'WebFetch',
  use_subagent: 'Agent', invokeSubAgent: 'Agent', delegate: 'Agent', todo_list: 'TodoWrite',
};

const model = m => (typeof m === 'string' && m ? (/^claude-/i.test(m) ? m.replace(/\./g, '-') : m) : undefined);
const iso = s => { if (!s) return 0; const t = Date.parse(String(s).replace(/(\.\d{3})\d+/, '$1')); return Number.isFinite(t) ? t : 0; };

function recordTool(s, ts, name, a) {
  if (!name) return;
  if (!a || typeof a !== 'object') a = {};
  const mcp = /^(.+?)___(.+)$/.exec(name); // Amazon Q / Kiro CLI MCP tools: <server>___<tool>
  if (mcp) return s.tool(ts, `mcp__${mcp[1]}__${mcp[2]}`);
  let canon = TOOLS[name] || name;
  // fs_write { command: create | str_replace | insert | append, path, file_text, new_str }
  if (name === 'fs_write' && a.command && a.command !== 'create') canon = 'Edit';
  s.tool(ts, canon, {
    command: canon === 'Bash' ? a.command : undefined, file_path: a.path ?? a.file_path ?? a.filePath,
    content: a.file_text ?? a.content ?? a.text, new_string: a.new_str ?? a.newStr ?? a.new_string,
    subagent_type: canon === 'Agent' ? (a.agent_name || a.name || name) : undefined,
  });
}

// ---- G1 / G2: ConversationState JSON. Each history item = one model request.
function readConversation(split, st, v, cwd, inYear) {
  const sid = v.conversation_id;
  const defModel = model(v.model_info?.model_id);
  let s = null;
  const open = () => (s ||= split.session({ id: sid, cwd, entry: 'cli' }));
  for (const item of v.history || []) {
    const [user, assistant, meta] = Array.isArray(item) ? item : [item?.user, item?.assistant, item?.request_metadata];
    const rm = meta || {};
    const start = Number(rm.request_start_timestamp_ms) || 0, end = Number(rm.stream_end_timestamp_ms) || start;
    const c = user?.content || {};
    const pts = iso(user?.timestamp) || start;
    const prompt = c.Prompt?.prompt ?? (typeof c.CancelledToolUses?.prompt === 'string' ? c.CancelledToolUses.prompt : null);
    if (c.CancelledToolUses && inYear(pts)) open().interrupt(pts);
    if (typeof prompt === 'string' && prompt.trim() && inYear(pts)) open().prompt(pts, prompt);
    else if (inYear(start)) open().event(start);
    const a = assistant?.ToolUse || assistant?.Response;
    if (a && inYear(end)) {
      open().reply(end, model(rm.model_id) || defModel || 'unknown', typeof a.content === 'string' ? a.content : '');
      for (const t of assistant.ToolUse?.tool_uses || []) recordTool(s, end, t.name || t.orig_name, t.args ?? t.orig_args);
    }
  }
  if (s) { s.end(); st.sessions++; }
  return !!s;
}

async function readSqlite(ctx, split, st, file, inYear) {
  const db = await openDb(file);
  if (!db) { st.bad++; return; }
  try {
    const tables = new Set(db.tables());
    const seen = new Set();
    // v2 first: after an upgrade the same conversation can be in both tables
    if (tables.has('conversations_v2')) {
      for (const r of db.iterate('select key, conversation_id, value from conversations_v2')) {
        let v; try { v = JSON.parse(r.value); } catch { st.bad++; continue; }
        v.conversation_id ||= r.conversation_id;
        if (seen.has(v.conversation_id)) continue;
        seen.add(v.conversation_id);
        readConversation(split, st, v, r.key, inYear);
      }
    }
    if (tables.has('conversations')) {
      for (const r of db.iterate('select key, value from conversations')) {
        let v; try { v = JSON.parse(r.value); } catch { st.bad++; continue; }
        if (!v.conversation_id || seen.has(v.conversation_id)) continue;
        seen.add(v.conversation_id);
        if (readConversation(split, st, v, r.key, inYear)) st.g1 = true;
      }
    }
  } catch (e) { st.bad++; ctx.log('sqlite read failed:', e.message); }
  finally { db.close(); }
}

// ---- G3: classic CLI sessions
async function readClassic(split, st, jsonFile, inYear) {
  const head = readJson(jsonFile);
  if (!head) { st.bad++; return; }
  const sid = head.session_id || path.basename(jsonFile, '.json');
  const defModel = model(head.session_state?.rts_model_state?.model_info?.model_id) || 'unknown';
  const turns = head.session_state?.conversation_metadata?.user_turn_metadatas || [];
  const endOf = new Map();
  for (const t of turns) for (const m of t.message_ids || []) endOf.set(m, iso(t.end_timestamp));
  let s = null, lastTs = iso(head.created_at);
  const open = () => (s ||= split.session({ id: sid, cwd: head.cwd, entry: 'cli' }));
  const jsonl = jsonFile.replace(/\.json$/, '.jsonl');
  if (fs.existsSync(jsonl)) {
    for await (const ev of readJsonl(jsonl)) {
      const d = ev.data || {};
      if (ev.kind === 'Prompt') {
        const ts = Math.round((Number(d.meta?.timestamp) || 0) * 1000) || lastTs;
        lastTs = ts;
        const text = (d.content || []).filter(p => p?.kind === 'text').map(p => p.data).join('\n');
        if (inYear(ts) && text.trim()) open().prompt(ts, text);
      } else if (ev.kind === 'AssistantMessage') {
        const ts = endOf.get(d.message_id) || lastTs;
        if (!inYear(ts)) continue;
        const text = (d.content || []).filter(p => p?.kind === 'text').map(p => p.data).join('\n');
        open().reply(ts, defModel, text);
        for (const p of d.content || []) if (p?.kind === 'toolUse') recordTool(s, ts, p.data?.name, p.data?.input ?? p.data?.args);
      } else if (ev.kind === 'ToolResults' && inYear(lastTs)) open().event(lastTs);
    }
  }
  for (const t of turns) {
    const ts = iso(t.end_timestamp);
    if (!inYear(ts)) continue;
    const u = { input: t.input_token_count || 0, output: t.output_token_count || 0, cacheRead: t.cache_read_input_token_count || 0, cacheWrite: t.cache_write_input_token_count || 0 };
    if (u.input || u.output || u.cacheRead || u.cacheWrite) { open().usage(ts, defModel, u); st.realTokens = true; }
    for (const m of t.metering_usage || []) if (m?.unit === 'credit') st.credits += Number(m.value) || 0;
    open().event(ts);
  }
  if (s) { s.end(); st.sessions++; }
}

// ---- G4: CLI 3.x / IDE 1.x event log
async function readEventLog(split, st, dir, inYear) {
  const head = readJson(path.join(dir, 'session.json')) || {};
  const sid = head.id || path.basename(dir);
  // child sessions (tangents, subagents): the parent field name is not documented; any *parent* key marks one
  const parentKey = Object.keys(head).find(k => /parent/i.test(k) && head[k]);
  const parentId = parentKey ? String(head[parentKey]) : undefined;
  const defModel = model(head.modelId) || 'unknown';
  const cwd = Array.isArray(head.workspacePaths) ? head.workspacePaths[0] : undefined;
  let s = null, turnCredits = 0;
  const open = () => (s ||= split.session({ id: sid, cwd, parentId, isSub: !!parentId, entry: head.source === 'ide' ? 'ide' : 'cli' }));
  const flush = () => { st.credits += turnCredits; turnCredits = 0; };
  const file = path.join(dir, 'messages.jsonl');
  if (fs.existsSync(file)) {
    for await (const ev of readJsonl(file)) {
      const p = ev.payload || ev;
      const ts = iso(ev.timestamp || p.timestamp);
      if (p.type === 'turn_start') flush();
      if (!inYear(ts)) continue;
      switch (p.type) {
        case 'user': if (typeof p.content === 'string' && p.content.trim()) open().prompt(ts, p.content); else open().event(ts); break;
        case 'assistant':
          if (p.operationType === 'Reasoning') open().event(ts);
          else open().reply(ts, model(p.modelId) || defModel, typeof p.content === 'string' ? p.content : '');
          break;
        case 'tool_call': recordTool(open(), ts, p.toolName || p.name, p.args ?? p.input ?? p.arguments); break;
        case 'usage_summary':
          // repeated summaries within one turn replace each other
          turnCredits = (p.promptTurnSummaries || []).filter(x => x?.unit === 'credit').reduce((a, x) => a + (Number(x.usage) || 0), 0);
          open().event(ts);
          break;
        case 'turn_end': open().event(ts); if (p.reason === 'cancelled' || p.cancelled) s.interrupt(ts); break;
        default: open().event(ts);
      }
    }
    flush();
  }
  if (s) { s.end(); st.sessions++; }
}

export async function collect(ctx) {
  const { year, paths: P } = ctx;
  const split = new Split(ctx);
  const inYear = ts => ts && new Date(ts).getFullYear() === year;
  const st = { sessions: 0, bad: 0, credits: 0, realTokens: false, g1: false };
  const cliDirs = P.isMac ? [path.join(P.appSupport, 'kiro-cli')]
    : P.isWin ? [path.join(P.appData, 'kiro-cli'), path.join(P.localAppData, 'kiro-cli')]
    : [path.join(P.xdgData, 'kiro-cli')];
  const kiroHomes = ctx.homes('kiro', [P.envDir('KIRO_HOME', '.kiro')]);
  const sqliteDirs = P.existing(cliDirs);

  for (const d of sqliteDirs) {
    const f = path.join(d, 'data.sqlite3');
    if (P.exists(f)) await readSqlite(ctx, split, st, f, inYear);
  }
  for (const h of kiroHomes) {
    const root = path.join(h, 'sessions');
    let ents = [];
    try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (!e.isDirectory()) continue;
      const dir = path.join(root, e.name);
      if (e.name === 'cli') {
        for (const f of fs.readdirSync(dir)) if (f.endsWith('.json')) await readClassic(split, st, path.join(dir, f), inYear);
        continue;
      }
      let subs = [];
      try { subs = fs.readdirSync(dir, { withFileTypes: true }); } catch {}
      for (const x of subs) if (x.isDirectory() && x.name.startsWith('sess_')) await readEventLog(split, st, path.join(dir, x.name), inYear);
    }
  }

  const parts = split.result();
  const days = dataDays(parts);
  const notes = [];
  if (!sqliteDirs.length && !kiroHomes.length) notes.push('No Kiro data found.');
  else if (!Object.keys(parts).length) notes.push(`No Kiro sessions in ${year}.`);
  if (Object.keys(parts).length && !st.realTokens) notes.push('Kiro bills credits, not tokens: no token counts are stored (Auto mode logs the model as "auto").');
  if (st.credits) notes.push(`Kiro credits logged in ${year}: ${Math.round(st.credits * 100) / 100} (classic and 3.x sessions only).`);
  if (st.g1) notes.push('kiro-cli 1.x keeps only the latest conversation per folder: older chats there were overwritten.');
  const ide = P.existing(['Kiro', 'kiro'].map(n => path.join(P.appSupport, n, 'User', 'globalStorage', 'kiro.kiroagent')));
  if (ide.length) notes.push('Old Kiro IDE 0.x chat snapshots (globalStorage/kiro.kiroagent) are not read.');
  if (st.bad) notes.push(`${st.bad} Kiro records could not be read.`);
  return {
    parts,
    coverage: {
      firstDay: days[0] || null, logsFrom: st.g1 ? days[0] || null : null,
      ...(st.g1 ? { retention: { setting: 'kiro-cli 1.x stores one conversation per folder', howTo: 'Update kiro-cli: version 2 and later keep every conversation.' } } : {}),
    },
    notes,
  };
}
