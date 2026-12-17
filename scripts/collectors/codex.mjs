// Codex collector: rollouts in <CODEX_HOME>/sessions/YYYY/MM/DD/*.jsonl[.zst] and <CODEX_HOME>/archived_sessions/,
// metadata (cwd, source, model, subagent edges) from <CODEX_HOME>/state_<n>.sqlite when present. The CLI, the IDE
// extension, the desktop app and `codex exec` all write the same rollouts; session_meta.originator/source tell them apart.
import { stat } from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import { Split } from '../lib/via.mjs';
import { readLines, openDb } from '../lib/io.mjs';

export const id = 'codex';
export const label = 'Codex';
export const brand = 'Codex';

const ROLLOUT = /^rollout-(\d{4}-\d{2}-\d{2})T.*\.jsonl(?:\.zst)?$/;
const PARALLEL = 6;

async function inParallel(items, fn) {
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(items.length, PARALLEL) }, async () => {
    while (index < items.length) await fn(items[index++]);
  }));
}

async function listRollouts(roots, year, stats) {
  const files = [];
  async function walk(dir, nested, root = false) {
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (root && error.code === 'ENOENT') stats.missingDirs++;
      else stats.directoryErrors++;
      return;
    }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (nested && entry.isDirectory()) {
        if (!root || Number(entry.name) <= year + 1) await walk(file, true);
      } else if (entry.isFile()) {
        const match = entry.name.match(ROLLOUT);
        // Earlier sessions may have been resumed this year. Include the UTC/local year boundary.
        if (match && match[1] <= `${year + 1}-01-02`) files.push(file);
      }
    }
  }
  await Promise.all(roots.flatMap(root => [
    walk(path.join(root, 'sessions'), true, true),
    walk(path.join(root, 'archived_sessions'), false, true),
  ]));
  return files;
}

// Calls visit(line) for each line; visit returning false stops early. → true if the file was read to the end
// (or visit stopped it), false if reading broke off: a damaged archive, a file that vanished mid-read.
async function visitLines(file, visit) {
  const stats = {};
  let last = '';
  for await (const line of readLines(file, stats)) {
    if (line.trim()) last = line;
    if (visit(line) === false) return true;
  }
  if (stats.readError) return false;
  // Node's zstd decoder does not report an archive cut short; nothing appends to a compressed rollout,
  // so an unfinished last line means the copy is incomplete.
  if (/\.zstd?$/.test(file) && last) { try { JSON.parse(last); } catch { return false; } }
  return true;
}

// Whether a zstd file is made of whole frames up to its last byte. Node's decoders (streaming and
// zstdDecompressSync) return the first frame and stop silently on a cut-off later one, so the frames are walked by
// their headers instead: no decompression, no zstd CLI.
export function zstdWhole(buf) {
  let i = 0;
  while (i < buf.length) {
    if (buf.length - i < 8) return false;
    const magic = buf.readUInt32LE(i);
    if ((magic & 0xFFFFFFF0) === 0x184D2A50) { i += 8 + buf.readUInt32LE(i + 4); continue; } // skippable frame
    if (magic !== 0xFD2FB528) return false;
    const fhd = buf[i + 4];
    const single = (fhd >> 5) & 1, fcsFlag = fhd >> 6;
    i += 5 + (single ? 0 : 1) + [0, 1, 2, 4][fhd & 3] + [single ? 1 : 0, 2, 4, 8][fcsFlag];
    for (let last = 0; !last;) {
      if (buf.length - i < 3) return false;
      const h = buf[i] | (buf[i + 1] << 8) | (buf[i + 2] << 16);
      last = h & 1;
      const type = (h >> 1) & 3, size = h >>> 3;
      if (type === 3) return false;
      i += 3 + (type === 1 ? 1 : size);
    }
    if ((fhd >> 2) & 1) i += 4; // content checksum
  }
  return i === buf.length;
}

// Which copy of a session to count (only when there are several): one that read to the end from a whole archive,
// then the most records, then one that read to the end, then a whole .zst (see zstdWhole), then the uncompressed
// .jsonl, and only then the newest.
const compressed = copy => /\.zstd?$/.test(copy.file);
export function pickCopy(read) {
  const whole = new Map();
  const intact = copy => {
    if (!compressed(copy)) return true;
    if (!whole.has(copy.file)) { let ok = false; try { ok = zstdWhole(fs.readFileSync(copy.file)); } catch {} whole.set(copy.file, ok); }
    return whole.get(copy.file);
  };
  if (read.length < 2) return read[0] || null;
  // a copy that read to the end from a whole archive first (a damaged copy can carry extra records and still miss
  // the reply the other one has), then the most records
  const good = r => Number(!!r.result.ok && intact(r.copy));
  return [...read].sort((a, b) => good(b) - good(a) || b.result.records - a.result.records || Number(b.result.ok) - Number(a.result.ok)
    || Number(intact(b.copy)) - Number(intact(a.copy))
    || Number(compressed(a.copy)) - Number(compressed(b.copy))
    || b.copy.mtime - a.copy.mtime || a.copy.file.localeCompare(b.copy.file))[0] || null;
}

function sourceInfo(source) {
  if (typeof source === 'string') {
    if (source.startsWith('{')) {
      try { return sourceInfo(JSON.parse(source)); } catch {}
    }
    return { source };
  }
  const sub = source?.subagent;
  if (typeof sub === 'string') return { source: 'subagent/' + sub, isSub: true };
  if (sub?.thread_spawn) {
    return { source: 'subagent/thread_spawn', isSub: true, parent: sub.thread_spawn.parent_thread_id };
  }
  if (sub) return { source: 'subagent/' + (sub.other || 'other'), isSub: true };
  return { source: source?.custom || 'unknown' };
}

// Newest state_<n>.sqlite in a Codex home (or its sqlite/ subfolder).
function stateDbs(root) {
  const out = [];
  for (const dir of [root, path.join(root, 'sqlite')]) {
    let names = []; try { names = fs.readdirSync(dir); } catch { continue; }
    const best = names.map(n => n.match(/^state_(\d+)\.sqlite$/)).filter(Boolean).sort((a, b) => Number(b[1]) - Number(a[1]))[0];
    if (best) out.push(path.join(dir, best[0]));
  }
  return out;
}

async function readState(roots, stats) {
  const threads = new Map(), parents = new Map();
  for (const root of roots) {
    for (const file of stateDbs(root)) {
      const db = await openDb(file);
      if (!db) { stats.stateUnavailable = true; continue; }
      try {
        const cols = new Set(db.all('PRAGMA table_info(threads)').map(c => c.name));
        const want = ['id', 'cwd', 'source', 'model'].filter(c => cols.has(c));
        const auto = cols.has('first_user_message') ? ", first_user_message LIKE 'Automation:%Automation ID:%' AS automation" : '';
        for (const row of db.iterate(`SELECT ${want.join(', ')}${auto} FROM threads`)) if (!threads.has(row.id)) threads.set(row.id, row);
        if (db.tables().includes('thread_spawn_edges')) {
          for (const row of db.iterate('SELECT child_thread_id, parent_thread_id FROM thread_spawn_edges')) parents.set(row.child_thread_id, row.parent_thread_id);
        }
      } catch { stats.stateUnavailable = true; }
      finally { db.close(); }
    }
  }
  return { threads, parents };
}

async function readHeader(file) {
  let meta, untimedYear;
  let first = true;
  const ok = await visitLines(file, line => {
    const isFirst = first;
    first = false;
    if (!isFirst && !line.includes('"session_meta"')) return;
    let record;
    try { record = JSON.parse(line); } catch { return; }
    if (isFirst && !record.type && record.id && record.timestamp && Object.hasOwn(record, 'instructions')) {
      // The pre-JSONL event format has a session date, but no timestamp on individual events.
      untimedYear = new Date(record.timestamp).getFullYear();
      return false;
    }
    const p = record.payload;
    if (record.type === 'session_meta' && (p?.id || p?.session_id)) {
      meta = {
        id: p.id || p.session_id, cwd: p.cwd, originator: p.originator, version: p.cli_version,
        threadSource: p.thread_source,
        firstOwnOrdinal: p.subagent_history_start_ordinal,
        // A long session is written in pages (history_mode "paginated"): a later page names the ordinal where it
        // continues the previous one. Pages are parts of one session, not copies of it.
        pageBase: p.history_mode === 'paginated' && Number.isFinite(p.history_base?.end_ordinal_exclusive) ? p.history_base.end_ordinal_exclusive : 0,
        ...sourceInfo(p.source),
      };
      meta.parent = p.parent_thread_id || meta.parent;
      return false;
    }
  });
  return { meta, ok, untimedYear };
}

// How the session was started: originator (codex_cli_rs, codex-tui, codex_vscode, Codex Desktop, …) and source.
export function entrypoint(meta, automation) {
  if (automation) return 'automation';
  if (meta.isSub) return 'subagent';
  if (/desktop/i.test(meta.originator)) return 'desktop';
  if (/vscode|vs ?code/i.test(meta.originator)) return 'vscode';
  if (/jetbrains/i.test(meta.originator)) return 'jetbrains';
  if (meta.source === 'cli' || meta.originator === 'codex-tui' && meta.source === 'unknown') return 'cli';
  if (meta.source === 'exec') return 'exec';
  if (meta.source === 'vscode') return 'vscode';
  return meta.source;
}

const INJECTED_TAGS = /<(environment_context|user_instructions|system-reminder|recommended_plugins|codex_internal_context|subagent_notification|turn_aborted|inter_agent_message|realtime_delegation|user_action|skill|guardian_tool_descriptions|guardian_context_omission)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const INJECTED_START = /^\s*(?:<(?:environment_context|user_instructions|system-reminder|recommended_plugins|codex_internal_context|subagent_notification|turn_aborted|inter_agent_message|realtime_delegation|user_action|skill|guardian_[\w-]+|\/?image)\b|\[Request interrupted by user|You are a subagent\b)/i;
const AUTOMATION = /^\s*Automation:[^\n]*\nAutomation ID:/i;

function humanText(text) {
  if (/^\s*# AGENTS\.md\b/i.test(text)) {
    const end = /<\/(?:INSTRUCTIONS|user_instructions)\s*>/i.exec(text);
    if (!end) return '';
    text = text.slice(end.index + end[0].length);
  }
  text = text.replace(INJECTED_TAGS, '').split(/\n---\s*\n+You are a subagent\b/i, 1)[0].trim();
  return INJECTED_START.test(text) ? '' : text;
}

function textParts(content) {
  if (typeof content === 'string') return [content];
  return Array.isArray(content) ? content
    .filter(part => part && typeof part.text === 'string'
      && ['input_text', 'output_text', 'text'].includes(part.type))
    .map(part => part.text) : [];
}

const TOOLS = new Map(Object.entries({
  shell: 'Bash', shell_command: 'Bash', exec_command: 'Bash', local_shell: 'Bash', local_shell_call: 'Bash',
  apply_patch: 'Edit', read_file: 'Read', view_image: 'Read', web_search: 'WebSearch', web_search_call: 'WebSearch',
  web_fetch: 'WebFetch', spawn_agent: 'Agent', subagent: 'Agent', update_plan: 'TodoWrite', write_stdin: 'Bash', send_message: 'SendMessage', web__run: 'WebSearch', wait: 'Wait',
  grep_files: 'Grep', list_dir: 'LS', glob: 'Glob', skill: 'Skill',
}));

function toolCall(p, cwd) {
  const rawName = p.name || p.type;
  const ns = p.namespace || '';
  // Namespaces gained a separate field in newer rollouts. Some include a trailing "__".
  if (rawName.startsWith('mcp__')) return [rawName, {}];
  if (ns.startsWith('mcp__')) return [ns.replace(/__$/, '') + '__' + rawName, {}];
  if (p.server && p.name) return [`mcp__${p.server}__${rawName}`, {}];

  const name = TOOLS.get(rawName) || rawName;
  let arg = p.arguments ?? p.input ?? p.action ?? {};
  if (typeof arg === 'string' && (name !== 'Edit' || arg.trimStart().startsWith('{'))) {
    try { arg = JSON.parse(arg) ?? {}; } catch {}
  }
  if (name === 'Bash') {
    const command = typeof arg === 'string' ? arg : arg.cmd ?? arg.command ?? p.command;
    return [name, { command: Array.isArray(command) ? command.join(' ') : command }];
  }
  if (name === 'Edit') {
    const patch = typeof arg === 'string' ? arg : arg.patch ?? arg.input ?? '';
    const files = new Set();
    let lines = 0;
    for (const line of String(patch).split('\n')) {
      const match = line.match(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/);
      if (match) files.add(path.resolve(cwd || '.', match[1].trim()));
      else if (line.startsWith('+')) lines++;
    }
    return [name, { file_paths: [...files], lines }];
  }
  if (name === 'Read') return [name, { file_path: arg.file_path ?? arg.path ?? arg.file }];
  if (name === 'Agent') return [name, { subagent_type: arg.subagent_type ?? arg.agent_type }];
  if (name === 'Skill') return [name, { skill: arg.skill ?? arg.name }];
  return [name, {}];
}

// Разворачивает вызов code mode (JS) во вложенные тулы. Если вложенных вызовов не видно — один Bash.
function codeModeCalls(p, cwd) {
  const code = String(p.input ?? p.arguments ?? '');
  const out = [];
  for (const m of code.matchAll(/\btools\.([A-Za-z_][\w$]*)\s*\(/g)) {
    const raw = m[1];
    if (raw.startsWith('mcp__')) { out.push([raw, {}]); continue; }
    const name = TOOLS.get(raw) || raw;
    // аргументы вложенного вызова не разбираем: команда/путь в JS могут быть выражениями
    out.push([name, name === 'Bash' ? { command: (code.slice(m.index, m.index + 400).match(/git\s+(commit|push)\b[^'"`]*/) || [''])[0] } : {}]);
  }
  return out.length ? out : [['Bash', {}]];
}

const TOKEN_FIELDS = ['input_tokens', 'output_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'reasoning_output_tokens'];
const counts = u => u && TOKEN_FIELDS.map(key => Number(u[key]) || 0);
const totalTokens = u => u.input + u.output + u.cacheRead + u.cacheWrite;
const CALL_TYPES = new Set(['function_call', 'custom_tool_call', 'web_search_call', 'local_shell_call', 'mcp_tool_call']);

// carry: what the previous page of a paginated session left behind (see collect()): `total` — its last running token
// total (undefined: no previous page was read), `autoStart` — the automation's starting message, still awaited or seen.
async function readRollout(file, meta, yearStart, yearEnd, carry = null) {
  const actions = [];
  const calls = new Set(), responseIds = new Set(), pairedMessages = new Map();
  let model = meta.model || 'unknown';
  let automation = meta.automation || meta.source === 'automation' || meta.threadSource === 'automation';
  // A session the metadata marks as an automation run starts with the automation's own instructions, with or without
  // the "Automation ID:" header: its first prompt (both logged copies) is not human input; later typed messages are.
  // The state belongs to the session, not the page: a later page only goes on waiting if no prompt came yet. A pair
  // (event + response item) of the starting message never spans pages, so the carried key has no turn.
  // A continuation page whose previous page was not read (pageBase > 0, no carry) has an unknown state: its first
  // message may be a person's, so only an explicit header (AUTOMATION) marks the starting message there.
  const autoStart = carry ? (carry.autoStart && { key: carry.autoStart.key, turn: null })
    : automation && !(meta.pageBase > 0) ? { key: null, turn: null } : null;
  const headerSeen = () => { automation = true; if (autoStart && autoStart.key === null) autoStart.key = '\0automation-header'; };
  const legacyUsage = [], recordedUsage = [];
  let badLines = 0, records = 0, resets = 0, turn = 0, previousTotal = meta.pageBase > 0 ? carry?.total : undefined; // a restart (no page base) keeps its own totals

  function addUsage(target, ts, delta, modelId, turnNumber) {
    if (!delta?.some(n => n > 0)) return;
    const [input, output, cached, writes, reasoning] = delta;
    const cacheRead = Math.min(input, cached);
    const cacheWrite = Math.min(input - cacheRead, writes);
    const usage = { input: input - cacheRead - cacheWrite, output, cacheRead, cacheWrite, reasoning };
    target.push({ ts, kind: 'usage', model: modelId, usage, turn: turnNumber });
  }

  function legacyTokens(ts, info) {
    const total = counts(info.total_token_usage);
    const last = counts(info.last_token_usage);
    let delta = last;
    // A later page continues the running total of the pages before it (carried over from the previous page). Without
    // the previous page, the first total is only a baseline: its own last_token_usage is all that is known to be new.
    if (total && previousTotal === undefined && meta.pageBase > 0) {
      previousTotal = total;
      if (last?.some(n => n > 0)) addUsage(legacyUsage, ts, last, model, turn);
      return;
    }
    if (total) {
      const difference = total.map((n, i) => n - (previousTotal?.[i] ?? 0));
      previousTotal = total;
      if (difference.every(n => n === 0)) return;
      if (difference.some(n => n < 0)) {
        resets++;
        delta = last?.some(n => n > 0) ? last : total;
      } else {
        delta = difference;
      }
    }
    addUsage(legacyUsage, ts, delta, model, turn);
  }

  function message(ts, kind, text, fromEvent) {
    if (kind === 'prompt' && AUTOMATION.test(text)) {
      headerSeen(); // the starting message, with its header: nothing more to skip
      return;
    }
    text = kind === 'prompt' ? humanText(text) : text.trim();
    if (!text) return;
    const key = kind + ':' + text.replace(/\s+/g, ' ');
    if (kind === 'prompt' && autoStart) {
      if (autoStart.key === null) { autoStart.key = key; autoStart.turn = turn; return; }
      if (autoStart.key === key && autoStart.turn === turn) return;
    }
    const pair = pairedMessages.get(key);
    if (pair && pair.fromEvent !== fromEvent && Math.abs(ts - pair.ts) <= 5000 && pair.turn === turn) {
      pairedMessages.delete(key);
      return;
    }
    pairedMessages.set(key, { fromEvent, ts, turn });
    actions.push({ ts, kind, text, model });
  }

  const ok = await visitLines(file, line => {
    if (!line.trim()) return;
    // Large tool results and SDK UI mirrors only contribute their timestamp.
    const short = /^\{"timestamp":"([^"]+)"(?:,"ordinal":(\d+))?,"type":"(response_item|event_msg)","payload":\{"type":"(function_call_output|custom_tool_call_output|item_completed)"/.exec(line);
    if (short) {
      records++;
      const ts = Date.parse(short[1]);
      if (ts >= yearStart && ts < yearEnd && !(Number(short[2]) < meta.firstOwnOrdinal) && !(Number(short[2]) >= meta.ordinalEnd)) actions.push({ ts });
      return;
    }
    let record;
    try { record = JSON.parse(line); } catch { badLines++; return; }
    records++;
    const p = record.payload || record;
    const ts = Date.parse(record.timestamp);
    if (!Number.isFinite(ts)) return;
    // copied from the parent (subagent) or written again in the next page of the session
    const copied = typeof record.ordinal === 'number' && (record.ordinal < meta.firstOwnOrdinal || record.ordinal >= meta.ordinalEnd);
    const inYear = ts >= yearStart && ts < yearEnd;
    if (record.type === 'turn_context') {
      if (p.model) model = p.model;
    }
    if (record.type === 'token_usage_record' || p.type === 'token_count') {
      if (copied) return;
      if (record.type === 'token_usage_record') {
        if (!p.response_id || !responseIds.has(p.response_id)) {
          if (p.response_id) responseIds.add(p.response_id);
          addUsage(recordedUsage, ts, counts(p.usage), p.model || model, turn);
        }
      } else if (p.info) {
        legacyTokens(ts, p.info);
      }
      if (inYear) actions.push({ ts });
      return;
    }
    // Messages of every year are classified (an automation started on 31 December has its starting message in the old
    // year: the first prompt of January is a person's), and only then filtered by the year.
    if (copied || record.type === 'session_meta') return;

    if (p.type === 'task_started' || p.type === 'turn_started' || p.type === 'task_complete' || p.type === 'turn_complete') {
      turn++;
      pairedMessages.clear();
    }
    if (p.type === 'turn_aborted') {
      actions.push({ ts, kind: 'interrupt' });
    } else if (p.type === 'user_message' && !meta.isSub) {
      message(ts, 'prompt', p.message || '', true);
    } else if (p.type === 'agent_message' && record.type === 'event_msg') {
      message(ts, 'reply', p.message || '', true);
    } else if (p.type === 'message' && p.role === 'user' && !meta.isSub) {
      const text = textParts(p.content);
      if (text.some(part => AUTOMATION.test(part))) headerSeen();
      else message(ts, 'prompt', text.map(humanText).filter(Boolean).join('\n'), false);
    } else if (p.type === 'message' && p.role === 'assistant') {
      message(ts, 'reply', textParts(p.content).join('\n'), false);
    } else if (record.type === 'realtime_item' && p.type === 'transcript_segment' && p.role === 'user' && !meta.isSub) {
      message(ts, 'prompt', p.text || p.transcript || '', false);
    } else if (CALL_TYPES.has(p.type)) {
      const callId = p.call_id || p.id;
      if ((!callId || !calls.has(callId)) && (p.type !== 'web_search_call' || !p.status || p.status === 'completed')) {
        if (callId) calls.add(callId);
        // code mode: «exec» запускает JS, внутри которого вызываются обычные тулы (tools.exec_command(...) и т. п.)
        if ((p.name || p.type) === 'exec' && !p.namespace?.startsWith?.('mcp__')) for (const call of codeModeCalls(p, meta.cwd)) actions.push({ ts, kind: 'tool', call });
        else actions.push({ ts, kind: 'tool', call: toolCall(p, meta.cwd) });
      }
    }
    actions.push({ ts });
  });
  // The two series do not share a cumulative baseline. Newer rollouts record one
  // usage row per response. Keep legacy deltas only for the preceding history.
  const first = recordedUsage[0];
  const old = first ? legacyUsage.filter(row => row.ts < first.ts) : legacyUsage;
  const previous = old.at(-1);
  if (first && previous && first.turn === previous.turn && first.ts - previous.ts <= 1000
      && Object.keys(first.usage).every(key => first.usage[key] === previous.usage[key])) {
    old.pop();
  }
  for (const row of [...old, ...recordedUsage]) actions.push(row);
  return { ok, actions: actions.filter(a => a.ts >= yearStart && a.ts < yearEnd), automation, badLines, records, resets,
    carry: { total: previousTotal ?? null, autoStart } }; // null: read, no total yet (the next page starts from 0)
}

function addBreakdown(map, key, session, isSub) {
  const row = map[key] ||= { sessions: 0, subagents: 0, prompts: 0, tokens: 0 };
  row.sessions += Number(!isSub);
  row.subagents += Number(isSub);
  row.prompts += session.prompts;
  row.tokens += session.tokens;
}

function aggregate(split, meta, result, bytes) {
  const s = split.session({ id: meta.id, cwd: meta.cwd, entry: entrypoint(meta, result.automation), isSub: meta.isSub, ...(meta.via ? { via: meta.via, child: meta.child } : {}) });
  const builder = s.b;
  builder.extra.byOriginator ||= Object.create(null); builder.extra.bySource ||= Object.create(null); builder.extra.byEntry ||= Object.create(null);
  builder.A.bytes += bytes;
  if (meta.version && !s.isSub) builder.A.versions[meta.version] = 1;
  for (const a of result.actions.sort((x, y) => x.ts - y.ts)) {
    switch (a.kind) {
      case 'prompt': s.prompt(a.ts, a.text); break;
      case 'reply': s.reply(a.ts, a.model, a.text); break;
      case 'usage': s.usage(a.ts, a.model, a.usage); break;
      case 'tool': s.tool(a.ts, ...a.call); break;
      case 'interrupt': s.interrupt(a.ts); break;
      default: s.event(a.ts);
    }
  }
  s.end();
  const extra = builder.extra;
  addBreakdown(extra.byOriginator, meta.originator || 'unknown', s, s.isSub);
  addBreakdown(extra.bySource, meta.source, s, s.isSub);
  addBreakdown(extra.byEntry, s.entry || 'unknown', s, s.isSub);
}

export async function collect(ctx) {
  const { year, log = () => {} } = ctx;
  const roots = ctx.homes('codex', [ctx.paths.envDir('CODEX_HOME', '.codex')]);
  const split = new Split(ctx);
  const stats = { missingDirs: 0, directoryErrors: 0, headerErrors: 0, readErrors: 0,
    badLines: 0, duplicateFiles: 0, splitSessions: 0, damagedCopies: 0, untimedOlder: 0, untimedInYear: 0, resets: 0, missingParents: 0, stateUnavailable: false };
  if (!roots.length) return { parts: {}, coverage: { firstDay: null, partial: false }, notes: ['No Codex home found (CODEX_HOME or ~/.codex).'] };
  const files = await listRollouts(roots, year, stats);
  const state = await readState(roots, stats);
  const byId = new Map();
  await inParallel(files, async file => {
    try {
      const { meta, ok, untimedYear } = await readHeader(file);
      if (Number.isFinite(untimedYear)) {
        stats[untimedYear === year ? 'untimedInYear' : 'untimedOlder']++;
        return;
      }
      if (!meta || !ok) { stats.headerErrors++; return; }
      const fallback = state.threads.get(meta.id);
      meta.cwd ||= fallback?.cwd;
      meta.model = fallback?.model;
      if (meta.source === 'unknown' && fallback?.source) Object.assign(meta, sourceInfo(fallback.source));
      meta.automation = Boolean(fallback?.automation);
      meta.parent ||= state.parents.get(meta.id);
      meta.isSub = Boolean(meta.isSub || meta.parent || ['guardian_review', 'subagent'].includes(meta.threadSource));
      if (!byId.has(meta.id)) byId.set(meta.id, []);
      byId.get(meta.id).push({ file, meta, ...(await stat(file).then(s => ({ mtime: s.mtimeMs, bytes: s.size }))) });
    } catch {
      stats.headerErrors++;
    }
  });
  // One session can be in sessions/ and archived_sessions/ (and in several homes): copies of one file have the same
  // name (with or without .zst); every copy is read, see pickCopy(). Files with other names and the same session id are
  // parts of the session: the pages of a paginated session (a page ends where the next one begins) or a restart.
  const sessions = [];
  for (const group of byId.values()) {
    const parts = new Map();
    for (const f of group) { const k = path.basename(f.file).replace(/\.zstd?$/, ''); (parts.get(k) || parts.set(k, []).get(k)).push(f); }
    const list = [...parts.entries()].sort(([ka, a], [kb, b]) => a[0].meta.pageBase - b[0].meta.pageBase || (ka < kb ? -1 : ka > kb ? 1 : 0)).map(([, copies]) => copies);
    list.forEach((copies, i) => {
      const next = list[i + 1]?.[0].meta.pageBase;
      for (const c of copies) c.meta.ordinalEnd = next > 0 ? next : Infinity;
    });
    stats.duplicateFiles += group.length - list.length;
    if (list.length > 1) stats.splitSessions++;
    sessions.push(list);
  }
  log(`indexed ${byId.size} session IDs across ${files.length} files, ${stats.duplicateFiles} duplicates`);

  // Via label: a launcher may know the session itself, one of its ancestors (subagent chain) or the root's folder.
  // → null (Split labels it by id) or { via, child }: child = the launcher says an agent, not a human, started it
  // (e.g. `codex exec` run by an agent inside a bb folder).
  function label(meta) {
    const own = split.classify({ id: meta.id });
    if (own.via !== 'direct') return null; // Split labels it by id
    let current = meta;
    const seen = new Set([meta.id]);
    while (current.parent && !seen.has(current.parent)) {
      seen.add(current.parent);
      const hit = split.classify({ id: current.parent });
      if (hit.via !== 'direct') return { via: hit.via, child: false };
      const parent = byId.get(current.parent)?.[0]?.meta || state.threads.get(current.parent);
      if (!parent) { stats.missingParents++; break; }
      current = parent.parent ? parent : { ...parent, parent: state.parents.get(parent.id) };
    }
    // A known native parent's folder takes precedence over a child's working directory.
    const root = current !== meta ? current : meta;
    return split.classify({ id: null, cwd: root.cwd || meta.cwd });
  }

  const yearStart = new Date(year, 0, 1).getTime(), yearEnd = new Date(year + 1, 0, 1).getTime();
  await inParallel(sessions, async pages => {
    // Per file, the most complete copy wins (pickCopy); copies that broke off or have fewer records are reported as damaged.
    // Pages are read in order; each one starts from the running token total and automation state the chosen copy of
    // the previous page ended with. A page that could not be read passes on no total.
    let result = null, chosen = null, bytes = 0, carry = null;
    for (const copies of pages) {
      const read = [];
      for (const copy of copies) {
        try { read.push({ copy, result: await readRollout(copy.file, copy.meta, yearStart, yearEnd, carry) }); }
        catch { stats.damagedCopies++; } // the rollout disappeared or changed during archiving
      }
      const best = pickCopy(read);
      if (!best) { stats.readErrors++; if (carry) carry = { ...carry, total: undefined }; continue; }
      carry = best.result.carry;
      if (!best.result.ok) stats.readErrors++;
      for (const r of read) if (r !== best && (!r.result.ok || r.result.records < best.result.records)) stats.damagedCopies++;
      stats.badLines += best.result.badLines;
      stats.resets += best.result.resets;
      bytes += best.copy.bytes;
      chosen ||= best.copy; // the first part carries the session's metadata
      if (!result) result = { ...best.result, actions: [...best.result.actions] };
      else { result.actions.push(...best.result.actions); result.automation ||= best.result.automation; }
    }
    if (!result || !result.actions.some(action => action.kind)) return;
    const { meta } = chosen;
    aggregate(split, { ...meta, ...label(meta) }, result, bytes);
  });

  const notes = [
    'Scheduled automation messages and native subagent prompts are excluded from human prompts. Some exec inputs cannot be distinguished from scripts.',
    'Native subagents (spawn_agent, guardian reviews) add tokens and tools, not prompts, hours or sessions.',
  ];
  if (stats.headerErrors || stats.readErrors || stats.directoryErrors || stats.badLines) {
    notes.push(`Read issues: ${stats.directoryErrors} directory errors, ${stats.headerErrors} files without readable metadata, ${stats.readErrors} failed file reads, ${stats.badLines} malformed JSONL lines.`);
  }
  if (stats.splitSessions) notes.push(`${stats.splitSessions} sessions written in several files (pages or restarts) were read across all of them.`);
  if (stats.damagedCopies) notes.push(`${stats.damagedCopies} damaged or cut-off session copies were skipped in favour of a complete copy.`);
  if (stats.untimedOlder) notes.push(`${stats.untimedOlder} older legacy files have no event timestamps.`);
  if (stats.untimedInYear) notes.push(`${stats.untimedInYear} legacy files from the selected year have no event timestamps and were skipped.`);
  if (stats.missingParents) notes.push(`${stats.missingParents} subagent ancestry chains lack a local parent; available ids and folders were used.`);
  if (stats.stateUnavailable) notes.push('Optional Codex SQLite metadata (state_<n>.sqlite) was unavailable or incomplete.');
  const parts = split.result();
  for (const p of Object.values(parts)) p.extra.scan = stats;
  const days = Object.values(parts).flatMap(p => Object.entries(p.A.days).filter(([, d]) => d.prompts || d.msgs || d.tokens).map(([k]) => k)).sort();
  return {
    parts,
    coverage: { firstDay: days[0] || null, partial: Boolean(stats.untimedInYear || stats.headerErrors || stats.readErrors) },
    notes,
  };
}
