// Antigravity collector (Google's agent IDE and its CLI `agy`).
//   CLI: <~/.gemini>/antigravity-cli/conversations/<id>.db (SQLite: steps + gen_metadata as protobuf) and
//        conversation_summaries.db (workspace, parent conversation, step count) next to conversations/.
//        Launchers run `agy` with their own data dirs and report them through ctx.homes('antigravity'): the same
//        conversations/<id>.db layout one or two levels down (T3 Code: …/providers/antigravity/<profile>/antigravity-acp/,
//        Orca: <userData>/agy-sessions/<slot>/), so every root is searched for conversations/ folders.
//   IDE: <~/.gemini>/antigravity/conversations/<id>.pb and <app data>/Antigravity/conversations/<id>.pb — encrypted
//        protobuf; only the date of the conversation is usable.
import { readdirSync, existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { Split } from '../lib/via.mjs';
import { openDb } from '../lib/io.mjs';
import { geminiRoots } from './gemini.mjs';

export const id = 'antigravity';
export const label = 'Antigravity';
export const brand = 'Antigravity';

const tools = new Map(Object.entries({
  run_command: 'Bash', read_file: 'Read', view_file: 'Read', view_file_outline: 'Read',
  edit_file: 'Edit', replace_file_content: 'Edit', multi_replace_file_content: 'Edit',
  write_file: 'Write', write_to_file: 'Write', grep_search: 'Grep', find_by_name: 'Glob',
  list_dir: 'LS', search_web: 'WebSearch', read_url_content: 'WebFetch', fetch_url: 'WebFetch',
  spawn_agent: 'Agent', load_skill: 'Skill', update_steps: 'TodoWrite',
}));

// The CLI DBs store uncompressed protobuf wire values. Decode only the tags used below
// (checked against independent per-turn totals and the indexed transcript).
function varint(bytes, offset) {
  let value = 0;
  let factor = 1;
  for (let i = offset; i < bytes.length && i < offset + 10; i++) {
    const byte = bytes[i];
    value += (byte & 127) * factor;
    if (byte < 128) return [value, i + 1];
    factor *= 128;
  }
  throw new Error('Invalid protobuf varint');
}

function fields(bytes, wanted) {
  const values = new Map();
  if (!(bytes instanceof Uint8Array)) return values;
  let offset = 0;
  while (offset < bytes.length) {
    const [tag, next] = varint(bytes, offset);
    offset = next;
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    let value;
    if (wire === 0) [value, offset] = varint(bytes, offset);
    else if (wire === 1) offset += 8;
    else if (wire === 5) offset += 4;
    else if (wire === 2) {
      const [size, start] = varint(bytes, offset);
      offset = start + size;
      if (wanted.has(field)) value = bytes.subarray(start, offset);
    } else throw new Error('Unsupported protobuf wire type');
    if (!field || offset > bytes.length) throw new Error('Invalid protobuf field');
    if (value !== undefined && wanted.has(field)) values.set(field, value);
  }
  return values;
}

const stampFields = new Set([1, 2]);
const metadataFields = new Set([1, 4, 8, 9]);
const tokenFields = new Set([1, 2, 3, 5, 9, 10]);
const genEnvelope = new Set([1]);
const genDetails = new Set([4, 19]);
const promptPayload = new Set([19]);
const replyPayload = new Set([20]);
const promptFields = new Set([2]);
const replyFields = new Set([1]);
const callFields = new Set([2, 3]);

function pbTime(bytes) {
  const stamp = fields(bytes, stampFields);
  const seconds = stamp.get(1);
  return seconds ? seconds * 1000 + Math.floor((stamp.get(2) || 0) / 1e6) : 0;
}

function text(bytes) {
  return bytes instanceof Uint8Array ? Buffer.from(bytes).toString('utf8') : '';
}

function json(raw, fallback) {
  try { return JSON.parse(raw); } catch { return fallback; }
}

function timestamp(raw) {
  return Date.parse(typeof raw === 'string' ? raw.replace(' ', 'T') : raw) || 0;
}

function tokenKey(tokens) {
  return [...tokenFields].map(k => tokens.get(k) || 0).join('/');
}

// The sqlite3 CLI fallback (Node < 22.13, db.cli) cannot return BLOBs as bytes: such columns are selected as hex(col)
// and decoded here (an empty string is hex(NULL)).
const unhex = v => (typeof v === 'string' ? (v ? Buffer.from(v, 'hex') : null) : v);
const blobCol = (db, expr, as) => (db.cli ? `hex(${expr}) AS ${as}` : `${expr} AS ${as}`);

// ACP clients (bb, T3 Code, …) put their own system prompt in front of the first user message as
// <system_instructions>…</system_instructions>: only the text after it was typed by a person.
export function humanPrompt(t) {
  const s = String(t || '');
  if (!/^\s*<system_instructions>/.test(s)) return s;
  const end = s.indexOf('</system_instructions>');
  return end < 0 ? '' : s.slice(end + '</system_instructions>'.length).replace(/^\s+/, '');
}

function readModels(db) {
  const models = new Map();
  for (const row of db.iterate(`SELECT ${blobCol(db, 'data', 'data')} FROM gen_metadata`)) {
    const data = unhex(row.data);
    const generation = fields(fields(data, genEnvelope).get(1), genDetails);
    const model = text(generation.get(19));
    if (!model || !generation.has(4)) continue;
    const key = tokenKey(fields(generation.get(4), tokenFields));
    if (models.has(key) && models.get(key) !== model) models.set(key, 'unknown');
    else models.set(key, model);
  }
  return models;
}

function readTool(payload) {
  const call = fields(payload, callFields);
  const raw = text(call.get(2));
  if (!raw) return null;
  const args = json(text(call.get(3)), {}) || {};
  let name = tools.get(raw) || raw;
  if (raw === 'call_mcp_tool' && args.ServerName && args.ToolName) {
    name = `mcp__${args.ServerName}__${args.ToolName}`;
  } else if (raw.startsWith('mcp_') && !raw.startsWith('mcp__')) {
    name = raw.replace(/^mcp_([^_]+)_/, 'mcp__$1__');
  }
  return { name, args: {
    command: args.CommandLine ?? args.command,
    file_path: args.Path ?? args.TargetFile ?? args.AbsolutePath,
    content: args.Content ?? args.CodeContent,
    new_string: args.Replacement ?? args.ReplacementContent,
    skill: args.SkillName ?? args.name,
    subagent_type: args.AgentType ?? args.subagent_type,
  } };
}

async function readSteps(file) {
  const db = await openDb(file);
  if (!db) throw new Error('unreadable');
  try {
    const models = readModels(db);
    const events = [];
    // Most payloads contain bulky tool outputs or system context. Only fetch
    // payloads needed for user and visible model messages.
    const rows = db.iterate(`
      SELECT step_type, ${blobCol(db, 'metadata', 'metadata')},
        ${blobCol(db, 'CASE WHEN step_type IN (14, 15) THEN step_payload END', 'payload')}
      FROM steps ORDER BY idx`);
    for (const r of rows) {
      const row = { step_type: Number(r.step_type), metadata: unhex(r.metadata), payload: unhex(r.payload) };
      const metadata = fields(row.metadata, metadataFields);
      const start = pbTime(metadata.get(1));
      const end = pbTime(metadata.get(8));
      if (!start && !end) continue;
      if (start) events.push({ type: 'event', ts: start });
      if (end > start) events.push({ type: 'event', ts: end });
      if (row.step_type === 14 && row.payload) {
        const prompt = humanPrompt(text(fields(fields(row.payload, promptPayload).get(19), promptFields).get(2)));
        if (prompt.trim()) events.push({ type: 'prompt', ts: start, text: prompt });
      }
      if (row.step_type === 15) {
        const ts = end || start;
        const tokens = fields(metadata.get(9), tokenFields);
        const model = models.get(tokenKey(tokens)) || 'unknown';
        const reply = text(fields(fields(row.payload, replyPayload).get(20), replyFields).get(1));
        if (reply.trim()) events.push({ type: 'reply', ts, model, text: reply });
        if (tokens.size) events.push({ type: 'usage', ts, model, usage: {
          input: tokens.get(2), output: tokens.get(3),
          cacheRead: tokens.get(5), reasoning: tokens.get(9),
        } });
      }
      if (row.step_type === 132) {
        const tool = readTool(metadata.get(4));
        if (tool) events.push({ type: 'tool', ts: start || end, ...tool });
      }
    }
    return events;
  } finally { db.close(); }
}

async function summaries(file) {
  if (!existsSync(file)) return new Map();
  const db = await openDb(file);
  if (!db) return new Map();
  try {
    return new Map(db.all(`
      SELECT conversation_id, workspace_uris, last_modified_time, step_count, parent_conversation_id
      FROM conversation_summaries`).map(row => [row.conversation_id, row]));
  } finally { db.close(); }
}

// conversations/ folders with CLI stores under a root (the root itself, antigravity-cli/, launcher slots), at most 3
// levels down; IDE (.pb), tmp and brain folders are not descended into.
const SKIP_DIRS = new Set(['tmp', 'history', 'brain', 'antigravity', 'node_modules', '.git']);
function cliConversationDirs(root) {
  const out = [];
  const go = (d, depth) => {
    let ents; try { ents = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (!e.isDirectory()) continue;
      if (e.name === 'conversations') out.push(path.join(d, e.name));
      else if (depth < 3 && !SKIP_DIRS.has(e.name)) go(path.join(d, e.name), depth + 1);
    }
  };
  go(root, 0);
  return out;
}

function list(dir, ext) {
  try { return readdirSync(dir).filter(f => f.endsWith(ext)); }
  catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return []; throw e; }
}

function cwdOf(row) {
  const uri = json(row?.workspace_uris, [])[0];
  try { return uri ? fileURLToPath(uri) : null; } catch { return null; }
}

export async function collect(ctx) {
  const { year } = ctx;
  const split = new Split(ctx);
  const start = new Date(year, 0, 1).getTime();
  const inYear = ts => ts && new Date(ts).getFullYear() === year;
  const counts = { cli: 0, subagents: 0, unreadable: 0, desktop: 0, empty: 0, copies: 0 };
  const seen = new Set();
  const roots = geminiRoots(ctx, 'antigravity');
  const desktopDirs = ctx.paths.existing(path.join(ctx.paths.appSupport, 'Antigravity', 'conversations'));
  const rows = new Map();
  const convDirs = [...new Set(roots.flatMap(cliConversationDirs))];
  for (const dir of convDirs) for (const [k, v] of await summaries(path.join(path.dirname(dir), 'conversation_summaries.db'))) if (!rows.has(k)) rows.set(k, v);

  // Via label: the conversation itself, an ancestor (subagents) or the root conversation's workspace.
  function origin(sid) {
    const own = split.classify({ id: sid });
    const parent = rows.get(sid)?.parent_conversation_id || null;
    if (own.via !== 'direct') return { via: null, isSub: own.child || !!parent };
    const chain = new Set([sid]);
    let current = sid;
    for (let p = parent; p && !chain.has(p); p = rows.get(p)?.parent_conversation_id) {
      chain.add(p); current = p;
      const hit = split.classify({ id: p });
      if (hit.via !== 'direct') return { via: hit.via, isSub: true };
    }
    return { via: split.classify({ id: null, cwd: cwdOf(rows.get(current)) || cwdOf(rows.get(sid)) }).via, isSub: !!parent };
  }

  function append(sid, entry, events) {
    const ev = events.filter(e => inYear(e.ts)).sort((a, b) => a.ts - b.ts);
    if (!ev.length) return false;
    const o = origin(sid);
    if (o.isSub) counts.subagents++;
    const session = split.session({ id: sid, cwd: cwdOf(rows.get(sid)), entry, isSub: o.isSub,
      parentId: rows.get(sid)?.parent_conversation_id || null, ...(o.via ? { via: o.via } : {}) });
    for (const e of ev) {
      switch (e.type) {
        case 'prompt': session.prompt(e.ts, e.text); break;
        case 'reply': session.reply(e.ts, e.model, e.text); break;
        case 'tool': session.tool(e.ts, e.name, e.args); break;
        case 'usage': session.event(e.ts); session.usage(e.ts, e.model, e.usage); break;
        case 'interrupt': session.event(e.ts); session.interrupt(e.ts); break;
        default: session.event(e.ts);
      }
    }
    session.end();
    return true;
  }

  // One store per conversation id: the same conversation can sit in two roots; the biggest copy wins.
  const best = new Map();
  for (const dbs of convDirs) {
    for (const file of list(dbs, '.db')) {
      const sid = file.slice(0, -3), full = path.join(dbs, file);
      let size = 0; try { size = statSync(full).size; } catch {}
      const b = best.get(sid);
      if (b) counts.copies++;
      if (!b || size > b.size) best.set(sid, { full, size });
    }
  }
  for (const [sid, { full }] of best) {
    seen.add(sid);
    const summary = rows.get(sid);
    const lastModified = timestamp(summary?.last_modified_time);
    if (summary?.step_count === 0) {
      try { if (inYear(lastModified) || inYear(statSync(full).mtimeMs)) counts.empty++; } catch {}
      continue;
    }
    if (lastModified && lastModified < start) continue;
    try {
      const events = await readSteps(full);
      if (events.length && append(sid, 'cli', events)) counts.cli++;
    } catch { counts.unreadable++; }
  }

  const pbDirs = [...roots.map(r => path.join(r, 'antigravity', 'conversations')), ...desktopDirs];
  for (const dir of pbDirs) {
    for (const file of list(dir, '.pb')) {
      const sid = file.slice(0, -3);
      if (seen.has(sid)) continue;
      const summary = rows.get(sid);
      if (summary?.step_count === 0) continue;
      // The IDE payload is opaque. A single observed timestamp places the conversation in the year,
      // with no guess about its duration or usage.
      try {
        const ts = timestamp(summary?.last_modified_time) || statSync(path.join(dir, file)).mtimeMs;
        if (append(sid, 'desktop', [{ type: 'event', ts }])) counts.desktop++;
        seen.add(sid);
      } catch { counts.unreadable++; }
    }
  }

  const notes = [
    'CLI sources: conversation_summaries.db, steps and gen_metadata in conversations/*.db. Models are matched to generations by their token counters.',
    'Antigravity input tokens already exclude the cache; output includes reasoning.',
    'IDE conversations (.pb) are encrypted: only their date is used (no prompts, tokens or tools).',
  ];
  if (counts.subagents) notes.push(`${counts.subagents} subagent conversations: their tokens and tools count, prompts and hours do not.`);
  if (counts.empty) notes.push(`Skipped ${counts.empty} empty CLI conversations.`);
  if (counts.desktop) notes.push(`${counts.desktop} IDE conversations with a date only.`);
  if (counts.unreadable) notes.push(`Skipped ${counts.unreadable} unreadable conversation stores.`);
  if (counts.copies) notes.push(`${counts.copies} duplicate CLI conversation store(s) in another root skipped (one copy per conversation id).`);
  const parts = split.result();
  for (const p of Object.values(parts)) p.extra.counts = counts;
  const firstDay = Object.values(parts).flatMap(p => Object.entries(p.A.days).filter(([, d]) => d.prompts || d.msgs || d.tokens).map(([k]) => k)).sort()[0] || null;
  return { parts, coverage: { firstDay, partial: false }, notes };
}
