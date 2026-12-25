// Cline: the VS Code extension `saoudrizwan.claude-dev` (also in Cursor, Windsurf, … and VS Code Server), the JetBrains
// plugin / standalone cline-core, and the Cline CLI. Two formats live side by side:
//  - classic (Cline ≤ 3.x, the "legacy" bundle of 4.x, CLI 1.x/2.x, JetBrains): `tasks/<id>/ui_messages.json` under the
//    extension's globalStorage and under `~/.cline/data` (see _clinetasks.mjs). tokensIn there EXCLUDES the cache.
//  - SDK (the "next" bundle of 4.x, CLI 3.x, desktop, kanban): `~/.cline/data/db/sessions.db` (table `sessions`) +
//    `~/.cline/data/sessions/<rootId>/<id>.messages.json`. metrics.inputTokens there INCLUDES the cache.
// `~/.cline/data` moves with CLINE_DATA_DIR, else $CLINE_DIR/data; CLINE_SESSION_DATA_DIR and CLINE_DB_DATA_DIR move
// `sessions/` and `db/`. On Windows it is %USERPROFILE%\.cline\data.
// Provider claude-code: Cline drives the Claude Code CLI, one Claude Code session per Cline turn (seen live: 8 for one
// task), and those transcripts carry the real work and tokens. Such sessions are skipped here entirely (as in Goose):
// the claude collector counts them from Claude Code's own logs.
import fs from 'node:fs';
import path from 'node:path';
import { dataDays } from '../lib/agg.mjs';
import { Split } from '../lib/via.mjs';
import { openDb, readJson } from '../lib/io.mjs';
import { extensionStorages } from './_vscode.mjs';
import { findTasks, readTask, replayTask, taskIndex } from './_clinetasks.mjs';

export const id = 'cline';
export const label = 'Cline';
export const brand = 'Cline';

const SDK_TOOLS = {
  run_commands: 'Bash', execute_command: 'Bash', bash: 'Bash',
  read_files: 'Read', read_file: 'Read',
  editor: 'Edit', apply_patch: 'Edit', replace_in_file: 'Edit',
  write_to_file: 'Write',
  search_codebase: 'Grep', search_files: 'Grep', list_files: 'LS',
  fetch_web_content: 'WebFetch', web_fetch: 'WebFetch', web_search: 'WebSearch',
  spawn_agent: 'Agent', skills: 'Skill', use_skill: 'Skill',
};

function sdkToolInput(name, input = {}) {
  const cmds = Array.isArray(input.commands) ? input.commands.map(c => (typeof c === 'string' ? c : c?.command || '')).join('\n') : input.command;
  const files = Array.isArray(input.paths) ? input.paths : Array.isArray(input.files) ? input.files.map(f => (typeof f === 'string' ? f : f?.path)) : null;
  return {
    command: cmds, file_path: input.path ?? input.file_path, file_paths: files || undefined,
    content: name === 'write_to_file' || input.command === 'create' ? input.content ?? input.file_text : undefined,
    new_string: input.new_str ?? input.new_string, skill: input.skill ?? input.name, subagent_type: input.agent ?? input.type,
  };
}

// "<user_input mode=\"act\">text</user_input>" → text; service inserts are dropped.
function humanText(content) {
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
  if (blocks.some(b => b?.type === 'tool_result')) return null;
  const texts = [];
  let image = false;
  for (const b of blocks) {
    if (b?.type === 'image' || b?.type === 'file' || b?.type === 'media') image = true;
    if (b?.type !== 'text' || typeof b.text !== 'string') continue;
    const m = b.text.match(/<user_input[^>]*>([\s\S]*?)<\/user_input>/);
    if (m) texts.push(m[1]);
    else texts.push(b.text.replace(/<(mode_notice|skill-root|environment_details|system-reminder)[^>]*>[\s\S]*?<\/\1>/g, ''));
  }
  const t = texts.join('\n').trim();
  return t || (image ? '[image]' : null);
}

const AGENT_CLI_PROVIDERS = new Set(['claude-code']);
// The session's source → an entry of the closed list (CONTRACT.md).
const entryOf = source => ['vscode', 'jetbrains', 'sdk'].find(e => String(source || '').toLowerCase().includes(e)) || 'cli';
const iso = s => { const t = Date.parse(s || ''); return Number.isFinite(t) ? t : 0; };

export async function collect(ctx) {
  const { year, paths: P } = ctx;
  const split = new Split(ctx);
  const notes = [];
  const st = { classic: 0, sdk: 0, imported: 0, automated: 0, unreadable: 0, missing: 0, viaAgent: 0 };

  const dataDirs = ctx.homes('cline', [
    P.env.CLINE_DATA_DIR ? path.resolve(P.env.CLINE_DATA_DIR) : P.env.CLINE_DIR ? path.join(P.env.CLINE_DIR, 'data') : P.join('.cline', 'data'),
  ]);

  // ---------- SDK sessions ----------
  const done = new Set();
  const sdkRows = [];
  for (const data of dataDirs) {
    const sessDir = P.env.CLINE_SESSION_DATA_DIR ? path.resolve(P.env.CLINE_SESSION_DATA_DIR) : path.join(data, 'sessions');
    const dbFile = path.join(P.env.CLINE_DB_DATA_DIR ? path.resolve(P.env.CLINE_DB_DATA_DIR) : path.join(data, 'db'), 'sessions.db');
    let rows = [];
    const db = await openDb(dbFile);
    if (db) {
      try { rows = db.all('SELECT * FROM sessions'); } catch (e) { st.unreadable++; notes.push(`Cline sessions.db could not be read (${e.code || e.message}).`); }
      finally { db.close(); }
    } else {
      // File backend (no SQLite): sessions/sessions.index.json, else one manifest per root session.
      const idx = readJson(path.join(sessDir, 'sessions.index.json'));
      if (idx?.sessions) rows = Object.entries(idx.sessions).map(([k, v]) => ({ session_id: k, ...v }));
      else {
        let names = []; try { names = fs.readdirSync(sessDir); } catch {}
        for (const n of names) { const m = readJson(path.join(sessDir, n, `${n}.json`)); if (m?.session_id) rows.push(m); }
      }
    }
    for (const r of rows) sdkRows.push({ ...r, sessDir });
  }
  // Roots first so that subagents inherit their parent's via label.
  sdkRows.sort((a, b) => (a.is_subagent ? 1 : 0) - (b.is_subagent ? 1 : 0));
  for (const r of sdkRows) {
    const sid = String(r.session_id);
    if (done.has(sid)) continue;
    const meta = typeof r.metadata_json === 'string' ? (() => { try { return JSON.parse(r.metadata_json); } catch { return {}; } })() : (r.metadata || {});
    if (meta?.importedFrom) { st.imported++; done.add(sid); continue; } // a copy of a Claude Code / Codex / OpenCode session
    if (AGENT_CLI_PROVIDERS.has(String(r.provider || ''))) { st.viaAgent++; done.add(sid); continue; } // counted by the claude collector
    const isSub = !!r.is_subagent || !!r.parent_session_id;
    const rootId = isSub ? String(r.parent_session_id || sid.split('__')[0]) : sid;
    const file = isSub
      ? path.join(r.sessDir, rootId, `${r.agent_id || sid.split('__').slice(1).join('__')}.messages.json`)
      : path.join(r.sessDir, sid, `${sid}.messages.json`);
    const doc = readJson(file) || (r.messages_path ? readJson(r.messages_path) : null);
    if (!doc || !Array.isArray(doc.messages)) { st.missing++; continue; }
    done.add(sid);
    // Scheduled / connector runs (metadata.trigger) are not typed by a person: tokens and tools only.
    const automated = !!meta?.trigger;
    if (automated) st.automated++;
    st.sdk++;
    const s = split.session({ id: sid, cwd: r.cwd || r.workspace_root, parentId: isSub ? rootId : null, isSub: isSub || automated, entry: entryOf(r.source) });
    let last = iso(r.started_at);
    for (const m of doc.messages) {
      const ts = Number.isFinite(m.ts) ? m.ts : last;
      if (!ts) continue;
      last = ts;
      if (m.metadata?.displayOnly) continue;
      const blocks = Array.isArray(m.content) ? m.content : [];
      if (m.role === 'user') {
        const t = humanText(m.content);
        if (t) s.prompt(ts, t); else s.event(ts);
        continue;
      }
      if (m.role !== 'assistant') continue;
      const model = m.modelInfo?.id || r.model || 'unknown';
      const text = typeof m.content === 'string' ? m.content : blocks.filter(b => b?.type === 'text').map(b => b.text).join('\n');
      s.reply(ts, model, text);
      const x = m.metrics;
      if (x) {
        const cr = x.cacheReadTokens || 0, cw = x.cacheWriteTokens || 0;
        s.usage(ts, model, { oneRequest: true, input: Math.max(0, (x.inputTokens || 0) - cr - cw), output: x.outputTokens || 0, cacheRead: cr, cacheWrite: cw, usd: x.cost > 0 ? x.cost : undefined });
      }
      for (const b of blocks) if (b?.type === 'tool_use' && b.name) s.tool(ts, SDK_TOOLS[b.name] || b.name, sdkToolInput(b.name, b.input || {}));
    }
    if (r.status === 'cancelled') s.interrupt(last);
    s.end();
  }

  // ---------- classic tasks ----------
  const roots = [
    ...dataDirs.map(dir => ({ dir, entry: 'jetbrains' })), // ~/.cline/data: JetBrains plugin, standalone core, CLI 1.x/2.x
    ...extensionStorages(P, ['saoudrizwan.claude-dev']).map(x => ({ dir: x.dir, entry: 'vscode' })),
  ];
  const indexes = new Map(roots.map(r => [r.dir, taskIndex(r.dir)]));
  const tasks = findTasks(roots).sort((a, b) => Number(a.id) - Number(b.id));
  for (const task of tasks) {
    if (done.has(task.id)) continue; // resumed in the SDK bundle: the SDK copy wins
    const data = readTask(task);
    if (!data) { st.unreadable++; continue; }
    const h = indexes.get(task.root.dir)?.get(task.id) || data.item || {};
    st.classic++;
    const s = split.session({ id: task.id, cwd: h.cwdOnTaskInitialization || h.workspace || null, entry: task.root.entry });
    replayTask(s, data, { flavor: 'cline' });
    s.end();
  }

  const parts = split.result();
  const days = dataDays(parts);
  if (!roots.length) notes.push('Cline data not found (~/.cline/data or the VS Code extension storage).');
  else if (!days.length) notes.push(`No Cline activity in ${year}.`);
  if (st.imported) notes.push(`${st.imported} sessions imported into Cline from other agents skipped (counted by those agents).`);
  if (st.viaAgent) notes.push(`${st.viaAgent} Cline sessions ran on the claude-code provider: skipped here, the claude collector counts them from Claude Code's own logs.`);
  if (st.automated) notes.push(`${st.automated} scheduled/connector runs counted for tokens and tools only.`);
  if (st.missing) notes.push(`${st.missing} Cline SDK sessions have no messages file.`);
  if (st.unreadable) notes.push(`${st.unreadable} Cline files could not be read.`);
  return { parts, coverage: { firstDay: days[0] || null, logsFrom: null }, notes };
}
