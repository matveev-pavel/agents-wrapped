// Goose (block/goose): one SQLite database for the CLI, the desktop app and ACP clients.
//   macOS, Linux: ${XDG_DATA_HOME:-~/.local/share}/goose/sessions/sessions.db   (etcetera uses XDG on macOS too)
//   Windows:      %APPDATA%\Block\goose\data\sessions\sessions.db
//   GOOSE_PATH_ROOT=<abs>: <abs>/data/sessions/sessions.db
// Tables: sessions (one row per session, `accumulated_*` = lifetime token totals), messages (content_json blocks),
// usage_ledger (v15+, one row per provider call). The schema grew from v1 to v18 by ALTER TABLE, so columns are probed.
import path from 'node:path';
import { dataDays } from '../lib/agg.mjs';
import { Split } from '../lib/via.mjs';
import { openDb } from '../lib/io.mjs';
import { scaleUsage, yearShare } from './_yearshare.mjs';

export const id = 'goose';
export const label = 'Goose';

// session_type → how it counts. sub_agent / hidden: tokens and tools only.
const HUMAN = new Set(['user', 'scheduled', 'acp', 'terminal', 'gateway']);
// CLI-agent providers: Goose drives another agent's CLI, which writes the real session (prompts, tools, tokens and the
// model it actually used) to its own logs; Goose keeps only the final text and a ledger that repeats the agent's tokens
// under the model name it asked for (seen live: Goose "gpt-5.5", Codex actually ran gpt-6.2-sol). Such sessions belong to
// that agent's collector and are skipped here.
const AGENT_PROVIDERS = { 'claude-code': 'Claude Code', codex: 'Codex', 'gemini-cli': 'Gemini CLI', 'cursor-agent': 'Cursor' };

const num = v => (typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : Number(v) || 0);
// created_timestamp is Unix seconds; Goose itself treats values > 1e10 as milliseconds
const secMs = v => { const n = num(v); return n > 1e10 ? n : n * 1000; };
// sessions.created_at / updated_at: 'YYYY-MM-DD HH:MM:SS' in UTC
const sqlUtc = s => (s ? Date.parse(String(s).replace(' ', 'T') + (/[zZ+]|[+-]\d\d:?\d\d$/.test(s) ? '' : 'Z')) || 0 : 0);
const parse = (s, d = null) => { if (s == null) return d; try { return JSON.parse(s); } catch { return d; } };

// Built-in (platform) tools are unprefixed; extension tools are `<extension>__<tool>` (= MCP servers).
const BUILTIN = {
  shell: 'Bash', write: 'Write', edit: 'Edit', tree: 'LS', read_image: 'Read', delegate: 'Agent',
  todo_write: 'TodoWrite', todo_read: 'TodoRead', summarize: 'summarize',
};
const BUILTIN_EXT = new Set(['developer', 'todo', 'summon', 'platform', 'chatrecall', 'apps', 'code_execution', 'scheduler', 'summarize', 'ext_manager', 'extensionmanager', 'tom', 'analyze']);

function recordTool(s, ts, name, a = {}) {
  if (!name) return;
  let ext = null, tool = name;
  const i = name.indexOf('__');
  if (i > 0) { ext = name.slice(0, i); tool = name.slice(i + 2); }
  if (ext && !BUILTIN_EXT.has(ext)) return s.tool(ts, `mcp__${ext}__${tool}`);
  // old developer extension: developer__text_editor { command: view | write | str_replace | insert | undo_edit, path }
  if (tool === 'text_editor') {
    const c = a.command;
    const canon = c === 'view' ? 'Read' : c === 'write' ? 'Write' : c === 'str_replace' || c === 'insert' ? 'Edit' : 'text_editor';
    return s.tool(ts, canon, { file_path: a.path, content: a.file_text, new_string: a.new_str });
  }
  // summon `load(source)` pulls a recipe / skill into context, like Claude Code's Skill; `load()` only lists them
  if (tool === 'load' && a.source) return s.tool(ts, 'Skill', { skill: a.source });
  s.tool(ts, BUILTIN[tool] || tool, {
    command: a.command, file_path: a.path, content: a.content, new_string: a.after ?? a.new_str,
    subagent_type: tool === 'delegate' ? (a.source || 'delegate') : undefined,
  });
}

function textOf(blocks) {
  return (Array.isArray(blocks) ? blocks : []).filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n');
}

export async function collect(ctx) {
  const { year, paths: P } = ctx;
  const split = new Split(ctx);
  const inYear = ts => ts && new Date(ts).getFullYear() === year;
  const root = P.env.GOOSE_PATH_ROOT && path.isAbsolute(P.env.GOOSE_PATH_ROOT) ? path.join(P.env.GOOSE_PATH_ROOT, 'data') : null;
  const defaults = root ? [root] : P.isWin ? [path.join(P.appData, 'Block', 'goose', 'data')] : [path.join(P.xdgData, 'goose')];
  const homes = ctx.homes('goose', defaults);
  const notes = [], st = { sessions: 0, subs: 0, dbs: 0, unreadable: 0, schema: new Set(), noLedger: 0, noCache: 0, copies: 0, crossYear: 0, viaAgent: {} };

  // The same session can sit in two databases (the standard data dir and a launcher's copy): keep the copy with the most
  // messages, then the most recently updated.
  const owner = new Map(); // session id → { file, n, at }
  for (const h of homes) {
    const file = path.join(h, 'sessions', 'sessions.db');
    if (!P.exists(file)) continue;
    const db = await openDb(file);
    if (!db) continue;
    try {
      const n = new Map(db.all('select session_id, count(*) as n from messages group by session_id').map(r => [String(r.session_id), num(r.n)]));
      for (const r of db.all('select id, updated_at from sessions')) {
        const c = { file, n: n.get(String(r.id)) || 0, at: sqlUtc(r.updated_at) }, b = owner.get(String(r.id));
        if (b) st.copies++;
        if (!b || c.n > b.n || (c.n === b.n && c.at > b.at)) owner.set(String(r.id), c);
      }
    } catch {} finally { db.close(); }
  }

  for (const h of homes) {
    const file = path.join(h, 'sessions', 'sessions.db');
    if (!P.exists(file)) continue;
    const db = await openDb(file);
    if (!db) { st.unreadable++; continue; }
    st.dbs++;
    try {
      const tables = new Set(db.tables());
      if (!tables.has('sessions') || !tables.has('messages')) { st.unreadable++; continue; }
      try { st.schema.add(db.get('select max(version) v from schema_version')?.v); } catch {}
      const cols = new Set(db.all('pragma table_info(sessions)').map(r => r.name));
      const mcols = new Set(db.all('pragma table_info(messages)').map(r => r.name));
      const col = (c, as = c) => (cols.has(c) ? `${c} as ${as}` : `null as ${as}`);
      const sessions = db.all(`select id, working_dir, created_at, updated_at, ${col('session_type')}, ${col('parent_session_id')},
        ${col('model_config_json')}, ${col('provider_name')}, ${col('accumulated_input_tokens', 'ain')}, ${col('accumulated_output_tokens', 'aout')},
        ${col('accumulated_cache_read_tokens', 'acr')}, ${col('accumulated_cache_write_tokens', 'acw')} from sessions`);
      if (!cols.has('accumulated_cache_read_tokens')) st.noCache++;
      const hasLedger = tables.has('usage_ledger');
      if (!hasLedger) st.noLedger++;
      const tags = new Map();
      if (tables.has('session_tags')) for (const r of db.all("select session_id, value from session_tags where key = 'client'")) tags.set(r.session_id, String(r.value));
      // parents first, so subagents inherit their parent's via label
      sessions.sort((a, b) => (a.parent_session_id ? 1 : 0) - (b.parent_session_id ? 1 : 0) || String(a.id).localeCompare(String(b.id)));
      const msgSql = `select role, content_json, created_timestamp, ${mcols.has('metadata_json') ? 'metadata_json' : 'null as metadata_json'} from messages where session_id = ? order by id`;

      for (const row of sessions) {
        if ((owner.get(String(row.id))?.file ?? file) !== file) continue; // a fuller copy lives in another database
        const agent = AGENT_PROVIDERS[String(row.provider_name || '')];
        if (agent) { if (inYear(sqlUtc(row.updated_at) || sqlUtc(row.created_at))) st.viaAgent[agent] = (st.viaAgent[agent] || 0) + 1; continue; }
        const type = row.session_type || 'user';
        const isSub = !HUMAN.has(type) || !!row.parent_session_id;
        const sessModel = parse(row.model_config_json, {})?.model_name || undefined;
        const client = tags.get(row.id) || '';
        const entry = type === 'acp' ? 'acp' : type === 'gateway' ? 'gateway' : type === 'scheduled' ? 'scheduled' : /desktop/i.test(client) ? 'desktop' : 'cli';
        const meta = { id: row.id, cwd: row.working_dir, parentId: row.parent_session_id || undefined, isSub, entry };
        let s = null;
        const open = () => (s ||= split.session(meta));
        let lastTs = 0, prompts = 0;
        const replyTimes = [];

        for (const m of db.iterate(msgSql, row.id)) {
          const ts = secMs(m.created_timestamp);
          if (m.role === 'assistant' && ts) replyTimes.push(ts);
          if (!inYear(ts)) continue;
          if (ts > lastTs) lastTs = ts;
          const blocks = parse(m.content_json, []);
          const md = parse(m.metadata_json, {}) || {};
          if (m.role === 'user') {
            const isToolResult = blocks.some(b => b?.type === 'toolResponse');
            const hidden = md.turnContext || md.compactionSummary || md.hideResponse || md.userVisible === false;
            const text = textOf(blocks);
            const hasImage = blocks.some(b => b?.type === 'image');
            if (isToolResult || hidden || (!text.trim() && !hasImage)) { open().event(ts); continue; }
            open().prompt(ts, text || '[Image attachment]'); prompts++;
          } else if (m.role === 'assistant') {
            const model = md.inference?.requestedModel || md.inference?.resolvedModel || sessModel;
            open();
            const text = textOf(blocks);
            const tools = blocks.filter(b => b?.type === 'toolRequest');
            if (text || tools.length || blocks.some(b => b?.type === 'thinking')) s.reply(ts, model, text);
            else s.event(ts);
            for (const b of tools) {
              const v = b.toolCall?.value;
              if (v?.name) recordTool(s, ts, v.name, v.arguments || {});
            }
          }
        }

        // ---- tokens: usage_ledger per call (per model); the rest of accumulated_* goes to the session model.
        // input_tokens INCLUDES cache read/write in Goose, so subtract them.
        const acc = { input: num(row.ain), output: num(row.aout), cacheRead: num(row.acr), cacheWrite: num(row.acw) };
        const endTs = lastTs || sqlUtc(row.updated_at) || sqlUtc(row.created_at);
        const got = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
        const put = (ts, model, u) => {
          if (!inYear(ts)) return;
          const cr = u.cacheRead || 0, cw = u.cacheWrite || 0;
          const input = Math.max(0, (u.input || 0) - cr - cw);
          if (!input && !u.output && !cr && !cw && u.usd == null) return;
          open().usage(ts, model || sessModel || 'unknown', { input, output: u.output || 0, cacheRead: cr, cacheWrite: cw, usd: u.usd, oneRequest: u.oneRequest });
          s.event(ts);
        };
        if (hasLedger) {
          for (const r of db.iterate('select created_timestamp, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost, cost_source from usage_ledger where session_id = ? order by id', row.id)) {
            const u = { input: num(r.input_tokens), output: num(r.output_tokens), cacheRead: num(r.cache_read_tokens), cacheWrite: num(r.cache_write_tokens) };
            for (const k in got) got[k] += u[k];
            if (r.cost_source === 'provider_reported' && num(r.cost) > 0) u.usd = num(r.cost);
            put(secMs(r.created_timestamp), r.model, { ...u, oneRequest: true });
          }
        }
        // the undated remainder of a session across New Year: split by the share of its replies in each year
        const rest = Object.fromEntries(Object.keys(acc).map(k => [k, Math.max(0, acc[k] - got[k])]));
        if (rest.input || rest.output) {
          const ys = yearShare(replyTimes, year) || yearShare([endTs], year);
          if (ys?.crosses) st.crossYear++;
          if (ys?.share) put(ys.at, sessModel, scaleUsage(rest, ys.share));
        }

        if (s) { s.end(); if (isSub) st.subs++; else if (prompts) st.sessions++; }
      }
    } catch (e) {
      st.unreadable++; ctx.log('read failed:', e.message);
    } finally { db.close(); }
  }

  const parts = split.result();
  const days = dataDays(parts);
  if (!homes.length) notes.push('No Goose data directory found.');
  else if (!st.dbs) notes.push('Goose data directory found, but no sessions.db.');
  else if (!st.sessions && !st.subs) notes.push(`No Goose sessions in ${year}.`);
  if (st.noCache) notes.push('Old Goose schema (before v14) has no cache columns: all input tokens are counted as uncached.');
  if (st.unreadable) notes.push(`${st.unreadable} Goose database(s) could not be read.`);
  const via = Object.entries(st.viaAgent).map(([a, n]) => `${n} through ${a}`).join(', ');
  if (via) notes.push(`Goose sessions run through another agent's CLI (${via}) are left to that agent's own logs: not counted as Goose.`);
  if (st.copies) notes.push(`${st.copies} duplicate Goose session(s) in another database skipped (one copy per session id).`);
  if (st.crossYear) notes.push(`${st.crossYear} Goose sessions cross a year boundary: their token totals without ledger rows are split by the share of replies in ${year}.`);
  return { parts, coverage: { firstDay: days[0] || null, partial: false }, notes };
}
