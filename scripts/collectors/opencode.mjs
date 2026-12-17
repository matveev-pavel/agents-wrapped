// OpenCode (sst/opencode): SQLite `opencode.db` (1.2+) with the v1 tables session/message/part and the v2 tables
// session_v2/session_message/session_part, plus the older JSON store `storage/{session,message,part}`.
// Data dir: `${XDG_DATA_HOME:-~/.local/share}/opencode` on every OS (OpenCode uses xdg-basedir, which has no
// Windows special case, so on Windows it is %USERPROFILE%\.local\share\opencode). Non-release channels write
// `opencode-<channel>.db` next to it; `OPENCODE_DB` points at a custom database file.
import fs from 'node:fs';
import path from 'node:path';
import { Split } from '../lib/via.mjs';
import { openDb, readJson } from '../lib/io.mjs';

export const id = 'opencode';
export const label = 'OpenCode';
export const brand = 'OpenCode';

const TOOLS = {
  bash: 'Bash', shell: 'Bash', read: 'Read', edit: 'Edit', multiedit: 'Edit', patch: 'Edit', apply_patch: 'Edit',
  write: 'Write', grep: 'Grep', glob: 'Glob', ls: 'LS', list: 'LS', websearch: 'WebSearch', webfetch: 'WebFetch',
  codesearch: 'WebSearch', task: 'Agent', subagent: 'Agent', skill: 'Skill', todowrite: 'TodoWrite',
};
// OpenCode names MCP tools `<server>_<tool>`; without the server list we can't split them safely, so they stay as is.
const toolName = n => TOOLS[n] || n;

function toolInput(a = {}) {
  return {
    command: a.command,
    file_path: a.filePath ?? a.file_path ?? a.path,
    content: a.content,
    new_string: a.newString ?? a.new_string,
    skill: a.skill ?? a.name,
    subagent_type: a.subagent_type ?? a.subagentType,
  };
}

// usd only when OpenCode logged a real (non-zero) cost; subscriptions log 0 and the price table fills in.
function messageUsage(message, normalizedOutput) {
  const t = message.tokens ?? {};
  // OpenCode 2 stores visible output separately; imported v1 records keep v1 counters (output includes reasoning).
  const reasoning = t.reasoning ?? 0;
  return {
    input: Math.max(0, t.input ?? 0), output: (t.output ?? 0) + (normalizedOutput ? reasoning : 0), reasoning,
    cacheRead: t.cache?.read ?? 0, cacheWrite: t.cache?.write ?? 0,
    usd: typeof message.cost === 'number' && message.cost > 0 ? message.cost : undefined,
  };
}

const parse = (s, st) => { try { return JSON.parse(s); } catch { st.invalid++; return null; } };
const listJson = dir => { try { return fs.readdirSync(dir, { recursive: true }).filter(f => f.endsWith('.json')).map(f => path.join(dir, f)); } catch { return []; } };
// A provider that runs Claude Code underneath: Claude Code writes its own transcript, the claude collector counts it.
const isClaudeAgent = (message, content) => message.model?.providerID === 'claude-agent' || message.providerID === 'claude-agent'
  || content.some(p => p?.native?.sessionID);

// Exchanges (a prompt and the replies to it) that went through claude-agent: Claude Code logs the whole exchange, so the
// prompt is skipped together with the replies. A reply names its prompt by parentID (v1) or follows it (v2).
// → Set of row indexes to skip; exchanges through other providers in the same session stay.
export function claudeAgentRows(rows) {
  const keyOf = [], claude = new Set();
  let current = null;
  rows.forEach(({ message, type, content, mid }, i) => {
    if (type === 'user') current = mid ?? message.id ?? `#${i}`;
    const key = type === 'user' ? current : message.parentID ?? current ?? `#${i}`;
    keyOf.push(key);
    if (isClaudeAgent(message, content)) claude.add(key);
  });
  return new Set(keyOf.flatMap((key, i) => claude.has(key) ? [i] : []));
}

// The same session in several databases (opencode-old.db, channel databases, a copy) is read once, from all copies:
// messages are merged by id, a message in several copies is taken from the one with the most content.
// → { meta, rows } ; meta from the copy with the most usable messages of the year.
export function mergeCopies(copies) {
  const ranked = [...copies].sort((a, b) => b.rows.length - a.rows.length);
  const byId = new Map(), loose = [];
  for (const { rows } of ranked) {
    for (const row of rows) {
      if (row.mid == null) { loose.push(row); continue; }
      const had = byId.get(row.mid);
      if (!had || row.content.length > had.content.length) byId.set(row.mid, row);
    }
  }
  const rows = [...byId.values(), ...loose].sort((a, b) => (a.message.time?.created ?? a.created) - (b.message.time?.created ?? b.created)
    || a.seq - b.seq || String(a.mid).localeCompare(String(b.mid)));
  return { meta: ranked[0].meta, rows };
}

export async function collect(ctx) {
  const { year, paths: P } = ctx;
  const split = new Split(ctx);
  const notes = [];
  const st = { invalid: 0, unreadable: 0, claudeAgent: 0, sessions: 0 };
  const first = new Date(year, 0, 1).getTime(), last = new Date(year + 1, 0, 1).getTime();
  const inYear = ts => ts >= first && ts < last;

  const roots = ctx.homes('opencode', [path.join(P.xdgData, 'opencode')]);
  const dbFiles = [];
  if (P.env.OPENCODE_DB && path.isAbsolute(P.env.OPENCODE_DB) && P.exists(P.env.OPENCODE_DB)) dbFiles.push(P.env.OPENCODE_DB);
  for (const r of roots) {
    let names = []; try { names = fs.readdirSync(r); } catch {}
    for (const n of names.sort()) if (/^opencode(-[\w.-]+)?\.db$/.test(n)) dbFiles.push(path.join(r, n));
  }

  const done = new Set(); // session ids already recorded
  const copiesById = new Map(); // session id → [{ meta, rows }], one per database that has it

  function record(meta, rows) {
    if (done.has(meta.id)) return;
    done.add(meta.id);
    const events = [];
    const add = (ts, fn) => { if (inYear(ts)) events.push({ ts, fn }); };
    let substantive = false;
    const toolIds = new Set();
    const skip = claudeAgentRows(rows);
    for (const [i, { message, type, content, created, normalizedOutput }] of rows.entries()) {
      if (skip.has(i)) { if (type === 'user') st.claudeAgent++; continue; }
      const ts = message.time?.created ?? created;
      // A fork copies the origin's messages with their original timestamps: skip the copied prefix.
      if (meta.fork_session_id && ts < meta.time_created) continue;
      if (!inYear(ts)) continue;
      const model = message.model?.id ?? message.modelID ?? 'unknown';
      const text = content.filter(p => p.type === 'text' && !p.synthetic && !p.ignored).map(p => p.text).filter(Boolean).join('\n');
      if (type === 'user') {
        const input = message.text ?? text;
        const hasFile = message.files?.length || content.some(p => p.type === 'file' && !p.synthetic);
        if (!String(input || '').trim() && !hasFile) continue;
        substantive = true;
        add(ts, s => s.prompt(ts, input || '[File attachment]'));
        continue;
      }
      if (type !== 'assistant' && type !== 'compaction') continue;
      const u = messageUsage(message, normalizedOutput);
      if (type === 'compaction' && !message.tokens && u.usd == null) continue;
      substantive = true;
      const completed = message.time?.completed;
      // Some migrated rows carry the import date as completion: then keep the request start.
      const end = completed >= ts && (normalizedOutput || completed - ts <= 3600e3) && inYear(completed) ? completed : ts;
      add(ts, s => s.event(ts));
      add(end, s => {
        if (type === 'assistant') {
          s.reply(end, model, text);
          if (message.error?.name === 'MessageAbortedError' || message.error?.type === 'aborted') s.interrupt(end);
        } else s.event(end);
        s.usage(end, model, u);
      });
      for (const part of content) {
        if (part?.type !== 'tool') continue;
        const name = part.name ?? part.tool;
        const callId = part.callID ?? part.id;
        if (!name || (callId && toolIds.has(callId))) continue;
        if (callId) toolIds.add(callId);
        const state = part.state ?? {};
        const toolTs = part.time?.created ?? state.time?.start ?? ts;
        const fin = part.time?.completed ?? state.time?.end;
        add(toolTs, s => s.tool(toolTs, toolName(name), toolInput(state.input ?? {})));
        if (fin) add(fin, s => s.event(fin));
      }
    }
    if (!substantive) return;
    st.sessions++;
    const s = split.session({ id: meta.id, cwd: meta.directory, parentId: meta.parent_id || null, isSub: !!meta.parent_id, entry: 'cli' });
    for (const e of events.sort((a, b) => a.ts - b.ts)) e.fn(s);
    s.end();
  }

  for (const file of dbFiles) {
    const db = await openDb(file);
    if (!db) { st.unreadable++; continue; }
    try {
      const tables = new Set(db.tables());
      const hasV2 = tables.has('session_v2') && tables.has('session_message');
      const hasV1 = tables.has('session') && tables.has('message') && tables.has('part');
      const hasParts2 = tables.has('session_part');
      const sessions = new Map();
      if (hasV1) for (const s of db.all('SELECT id, directory, parent_id, time_created FROM session')) sessions.set(s.id, { ...s, source: 'v1' });
      if (hasV2) {
        const cols = new Set(db.all('PRAGMA table_info(session_v2)').map(c => c.name));
        const fork = cols.has('fork_session_id') ? 'fork_session_id' : 'NULL AS fork_session_id';
        for (const s of db.all(`SELECT id, directory, parent_id, ${fork}, time_created FROM session_v2`)) sessions.set(s.id, { ...s, source: 'v2' });
      }
      const v2sql = hasV2 ? `SELECT m.id, m.type, m.data, m.time_created, ${hasV1 ? 'old.id IS NULL' : '1'} AS normalized
        FROM session_message m ${hasV1 ? 'LEFT JOIN message old ON old.id = m.id' : ''}
        WHERE m.session_id = ? AND m.time_created >= ? AND m.time_created < ? AND m.type IN ('user','assistant','compaction')
        ORDER BY m.seq` : null;
      const v1sql = 'SELECT id, data, time_created FROM message WHERE session_id = ? AND time_created >= ? AND time_created < ? ORDER BY time_created, id';
      for (const meta of sessions.values()) {
        const rows = [];
        if (meta.source === 'v2') {
          for (const row of db.all(v2sql, meta.id, first, last)) {
            const message = parse(row.data, st);
            if (!message) continue;
            let content = Array.isArray(message.content) ? message.content : [];
            // Newer OpenCode moves message content to session_part and leaves `content` empty.
            if (!content.length && hasParts2) content = db.all('SELECT type, data FROM session_part WHERE message_id = ? ORDER BY ordinal', row.id)
              .map(p => { const d = parse(p.data, st); return d && typeof d === 'object' ? { type: p.type, ...d } : null; }).filter(Boolean);
            rows.push({ message, type: row.type, content, created: row.time_created, normalizedOutput: !!row.normalized, mid: row.id, seq: rows.length });
          }
        } else {
          for (const row of db.all(v1sql, meta.id, first, last)) {
            const message = parse(row.data, st);
            if (!message) continue;
            const content = db.all('SELECT data FROM part WHERE message_id = ? ORDER BY id', row.id).map(p => parse(p.data, st)).filter(Boolean);
            rows.push({ message, type: message.role, content, created: row.time_created, normalizedOutput: false, mid: row.id, seq: rows.length });
          }
        }
        (copiesById.get(meta.id) || copiesById.set(meta.id, []).get(meta.id)).push({ meta, rows });
      }
    } catch (e) {
      st.unreadable++;
      notes.push(`OpenCode database ${path.basename(file)} could not be read (${e.code || e.message}).`);
    } finally { db.close(); }
  }
  for (const copies of copiesById.values()) { const { meta, rows } = mergeCopies(copies); record(meta, rows); }

  // Old JSON store (before SQLite): only sessions no database knows.
  for (const root of roots) {
    const storage = path.join(root, 'storage');
    for (const file of listJson(path.join(storage, 'session'))) {
      const m = readJson(file);
      if (!m?.id) { st.invalid++; continue; }
      if (done.has(m.id) || copiesById.has(m.id)) continue;
      const meta = { id: m.id, directory: m.directory, parent_id: m.parentID, time_created: m.time?.created };
      const rows = [];
      for (const mf of listJson(path.join(storage, 'message', m.id))) {
        const message = readJson(mf);
        if (!message?.id || !inYear(message.time?.created)) continue;
        const content = listJson(path.join(storage, 'part', message.id)).map(f => readJson(f)).filter(Boolean);
        rows.push({ message, type: message.role, content, created: message.time?.created, normalizedOutput: false, mid: message.id });
      }
      rows.sort((a, b) => a.created - b.created || a.mid.localeCompare(b.mid));
      record(meta, rows);
    }
  }

  const parts = split.result();
  const days = Object.values(parts).flatMap(r => Object.keys(r.A.days || {})).sort();
  if (!roots.length && !dbFiles.length) notes.push('OpenCode data directory not found.');
  else if (!st.sessions) notes.push(`No OpenCode messages in ${year}.`);
  if (st.claudeAgent) notes.push(`${st.claudeAgent} exchanges through the claude-agent provider skipped: Claude Code logs them itself.`);
  if (st.sessions) notes.push('Cost comes from OpenCode\'s own cost field when it is non-zero; subscription replies (cost 0) are priced from the table.');
  if (st.invalid || st.unreadable) notes.push(`Skipped ${st.invalid} bad JSON records, ${st.unreadable} unreadable files.`);
  return { parts, coverage: { firstDay: days[0] || null, partial: false }, notes };
}
