// Cursor collector: the IDE (Chat/Agent/Composer) and the cursor-agent CLI. Low confidence: written from third-party
// parsers (cursor-history, ORG2, agentlytics, xurl, codeburn) and synthetic fixtures; no live Cursor data was checked.
// One session id is shared by three layers; read in this order and keep the first:
//   A. IDE: <Cursor user dir>/globalStorage/state.vscdb, table cursorDiskKV: composerData:<id> + bubbleId:<id>:<bubble>.
//   B. CLI: ~/.cursor/chats/<md5(cwd)>/<id>/store.db and ~/.cursor/acp-sessions/<id>/store.db (blob graph, no times).
//   C. Transcripts: ~/.cursor/projects/<path>/agent-transcripts/<id>.jsonl or <id>/<id>.jsonl (+ subagents/).
// Cursor keeps real token usage on its servers: local token counts are almost always zero.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Split } from '../lib/via.mjs';
import { openDb, readJson, readJsonl, walk } from '../lib/io.mjs';

export const id = 'cursor';
export const label = 'Cursor';
export const brand = 'Cursor';

const TOOLS = {
  read_file: 'Read', readfile: 'Read', read: 'Read', edit_file: 'Edit', search_replace: 'Edit', strreplace: 'Edit', edit: 'Edit',
  applypatch: 'Edit', apply_patch: 'Edit', multiedit: 'Edit', write: 'Write', create_file: 'Write',
  run_terminal_command: 'Bash', run_terminal_cmd: 'Bash', shell: 'Bash', grep_search: 'Grep', grep: 'Grep', ripgrep: 'Grep',
  file_search: 'Glob', glob_file_search: 'Glob', glob: 'Glob', list_dir: 'LS', ls: 'LS', web_search: 'WebSearch', websearch: 'WebSearch',
  fetch: 'WebFetch', webfetch: 'WebFetch', web_fetch: 'WebFetch', todo_write: 'TodoWrite', todowrite: 'TodoWrite',
  task: 'Agent', subagent: 'Agent', task_v2: 'Agent',
};
export function toolName(raw) {
  const n = String(raw || 'unknown');
  const mcp = n.match(/^mcp[_-]([^_]+)_(.+)$/);
  if (mcp) return `mcp__${mcp[1]}__${mcp[2]}`;
  const k = n.replace(/_v\d+$/, '').toLowerCase();
  return TOOLS[k] || TOOLS[k.replace(/_/g, '')] || n.replace(/_v\d+$/, '');
}
function toolInput(args) {
  if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
  args ||= {};
  return {
    command: args.command, file_path: args.targetFile ?? args.target_file ?? args.file_path ?? args.path ?? args.relativeWorkspacePath,
    content: args.contents ?? args.content, new_string: args.new_string ?? args.newString, subagent_type: args.subagent_type ?? args.subagentType,
  };
}

const toMs = v => { const n = typeof v === 'number' ? v : Date.parse(v); return Number.isFinite(n) && n > 1e12 ? n : 0; };
const inYear = (ts, year) => !!ts && new Date(ts).getFullYear() === year;
const fileCwd = uri => { try { return uri?.startsWith?.('file://') ? fileURLToPath(uri) : uri || null; } catch { return null; } };
const modelOf = m => (m && m !== 'default' ? m : null);

// Human text of a CLI/transcript user message: the part inside <user_query>, without injected blocks.
function userQuery(text) {
  const m = String(text || '').match(/<user_query>([\s\S]*?)<\/user_query>/);
  if (m) return m[1].trim();
  const t = String(text || '').trim();
  return t.startsWith('<') ? '' : t;
}
const blocksText = content => typeof content === 'string' ? content
  : Array.isArray(content) ? content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n') : '';
const toolCalls = content => (Array.isArray(content) ? content : []).filter(b => b && /^tool[-_](call|use)$/.test(b.type))
  .map(b => ({ name: b.toolName ?? b.name, args: b.args ?? b.input }));

// ---------- A. IDE ----------
async function workspaceFolders(userDir) {
  const map = new Map(); // composerId → folder
  const ws = path.join(userDir, 'workspaceStorage');
  let dirs = []; try { dirs = fs.readdirSync(ws); } catch { return map; }
  for (const d of dirs) {
    const folder = fileCwd(readJson(path.join(ws, d, 'workspace.json'))?.folder);
    if (!folder) continue;
    const db = await openDb(path.join(ws, d, 'state.vscdb'));
    if (!db) continue;
    try {
      const row = db.get("SELECT value FROM ItemTable WHERE key = 'composer.composerData'");
      const all = row ? JSON.parse(String(row.value)).allComposers || [] : [];
      for (const c of all) if (c?.composerId && !map.has(c.composerId)) map.set(c.composerId, folder);
    } catch {} finally { db.close(); }
  }
  return map;
}

// One IDE conversation. dry: only tell whether it has substance in the year (nothing is counted).
function replayIde(c, bubbles, folders, ctx, split, stats, dry = false) {
  const sid = c.composerId;
  const parentId = c.subagentInfo?.parentComposerId || null;
  let s = null;
  if (!dry) {
    const cwd = fileCwd(c.workspaceIdentifier?.uri?.fsPath || c.workspaceIdentifier?.uri?.path) || c.trackedGitRepos?.[0]?.repoPath || folders.get(sid) || null;
    s = split.session({ id: sid, cwd, parentId, isSub: !!parentId, entry: 'ide' });
  }
  let ts = toMs(c.createdAt), substance = false;
  for (const b of bubbles) {
    const t = toMs(b.createdAt) || toMs(b.timingInfo?.clientRpcSendTime) || toMs(b.timingInfo?.clientSettleTime) || toMs(b.timingInfo?.clientEndTime);
    if (t) ts = t; else if (!dry) stats.undated++;
    if (!ts) continue;
    const y = inYear(ts, ctx.year);
    if (b.type === 1) {
      const text = String(b.text || '').trim();
      if (text && y) substance = true;
      if (!dry) { if (text) s.prompt(ts, b.text); else s.event(ts); }
      continue;
    }
    if (b.type !== 2) { if (!dry) s.event(ts); continue; }
    const tc = b.tokenCount || {};
    const tf = b.toolFormerData;
    if (y && (String(b.text || '').trim() || tc.inputTokens || tc.outputTokens || tf?.name)) substance = true;
    if (dry) continue;
    const model = modelOf(b.modelInfo?.modelName) || modelOf(c.modelConfig?.modelName) || 'unknown';
    s.reply(ts, model, b.text || '');
    if (tc.inputTokens || tc.outputTokens) { s.usage(ts, model, { input: tc.inputTokens || 0, output: tc.outputTokens || 0 }); stats.tokenBubbles++; }
    if (tf?.name) { s.tool(ts, toolName(tf.name), toolInput(tf.params ?? tf.rawArgs)); if (tf.status === 'cancelled') stats.cancelledTools++; }
  }
  if (dry) return substance;
  if (c.status === 'aborted') s.interrupt(ts);
  const end = toMs(c.lastUpdatedAt);
  if (end && end - ts < 10 * 60000) s.event(end);
  s.end();
  return substance;
}

async function readIde(userDir, ctx, split, seen, deferred, stats, starts) {
  const db = await openDb(path.join(userDir, 'globalStorage', 'state.vscdb'));
  if (!db) return;
  const folders = await workspaceFolders(userDir);
  const yearStart = new Date(ctx.year, 0, 1).getTime();
  try {
    if (!db.tables().includes('cursorDiskKV')) return;
    const composers = [];
    for (const row of db.iterate("SELECT key, value FROM cursorDiskKV WHERE key GLOB 'composerData:*'")) {
      try { const c = JSON.parse(String(row.value)); c.composerId ||= row.key.slice('composerData:'.length); composers.push(c); } catch { stats.unreadable++; }
    }
    // parents first, so subagent sessions inherit their parent's via label
    composers.sort((a, b) => Number(!!a.subagentInfo) - Number(!!b.subagentInfo));
    // A session id counts as done only once something of substance from the year was read from it (a prompt or a reply
    // with text, a tool call, tokens): an emptied composerData (Cursor clears old conversations) or bubbles without
    // content must not hide a full copy of the same session in store.db or a transcript. Such a session is replayed
    // at the end only if no other layer had it (deferred).
    for (const c of composers) {
      const sid = c.composerId;
      if (seen.has(sid) || deferred.has(sid)) continue;
      if (toMs(c.lastUpdatedAt) && toMs(c.lastUpdatedAt) < yearStart) continue;
      let bubbles;
      if (Array.isArray(c.fullConversationHeadersOnly)) {
        bubbles = c.fullConversationHeadersOnly.map(h => {
          const r = db.get('SELECT value FROM cursorDiskKV WHERE key = ?', `bubbleId:${sid}:${h.bubbleId}`);
          try { return r ? JSON.parse(String(r.value)) : null; } catch { return null; }
        }).filter(Boolean);
      } else bubbles = Array.isArray(c.conversation) ? c.conversation : [];
      if (!bubbles.length) continue;
      if (toMs(c.createdAt)) starts.set(sid, toMs(c.createdAt));
      const emit = (dry = false) => replayIde(c, bubbles, folders, ctx, split, stats, dry);
      if (emit(true)) { emit(); seen.add(sid); stats.ide++; } else deferred.set(sid, emit);
    }
  } finally { db.close(); }
}

// ---------- B. CLI store.db ----------
// Leaves (messages) in order: the root blob is a list of 34-byte frames (0x0a = message, 0x12 = subtree) of 32-byte
// sha256 ids; a leaf is JSON, sometimes behind a short protobuf prefix.
function storeMessages(db, rootId) {
  // the sqlite3 CLI fallback (db.cli) returns BLOBs as text: read them as hex there
  const get = idHex => (db.cli ? (h => (h ? Buffer.from(String(h), 'hex') : null))(db.get('SELECT hex(data) AS h FROM blobs WHERE id = ?', idHex)?.h)
    : db.get('SELECT data FROM blobs WHERE id = ?', idHex)?.data);
  const out = [], visited = new Set();
  const leaf = buf => {
    const i = buf.indexOf(0x7b);
    if (i < 0) return;
    try { const o = JSON.parse(Buffer.from(buf.subarray(i)).toString('utf8')); if (o?.role) out.push(o); } catch {}
  };
  const visit = (idHex, depth) => {
    if (!idHex || visited.has(idHex) || depth > 64) return;
    visited.add(idHex);
    const raw = get(idHex);
    if (!raw) return;
    const buf = Buffer.from(raw);
    const first = buf.indexOf(0x7b);
    if (first === 0 || (first > 0 && first < 8 && !(buf[0] === 0x0a && buf[1] === 0x20) && !(buf[0] === 0x12 && buf[1] === 0x20))) return leaf(buf);
    let i = 0;
    while (i + 34 <= buf.length && (buf[i] === 0x0a || buf[i] === 0x12) && buf[i + 1] === 0x20) {
      visit(buf.subarray(i + 2, i + 34).toString('hex'), depth + 1);
      i += 34;
    }
  };
  visit(rootId, 0);
  return out;
}

async function readStore(file, sid, entry, ctx, split, stats, starts) {
  const db = await openDb(file);
  if (!db) { stats.unreadable++; return false; }
  try {
    const row = db.get("SELECT value FROM meta WHERE key = '0'");
    if (!row) return false;
    const meta = JSON.parse(Buffer.from(String(row.value), 'hex').toString('utf8'));
    const side = readJson(path.join(path.dirname(file), 'meta.json')) || {};
    const start = toMs(meta.createdAt) || toMs(side.createdAtMs);
    const end = toMs(side.updatedAtMs);
    if (!start) { stats.undated++; return false; }
    starts.set(sid, start);
    const msgs = storeMessages(db, meta.latestRootBlobId);
    if (!msgs.length || !inYear(start, ctx.year)) return false;
    const model = modelOf(meta.lastUsedModel) || 'unknown';
    const substance = msgs.some(m => !m.providerOptions?.cursor?.isSummary && (m.role === 'user' ? !!userQuery(blocksText(m.content))
      : m.role === 'assistant' && (!!blocksText(m.content).trim() || toolCalls(m.content).length > 0 || !!m.tool_calls?.length)));
    const emit = () => {
      const s = split.session({ id: sid, cwd: side.cwd || null, entry });
      for (const m of msgs) {
        if (m.providerOptions?.cursor?.isSummary) continue;
        if (m.role === 'user') { const q = userQuery(blocksText(m.content)); if (q) s.prompt(start, q); }
        else if (m.role === 'assistant') {
          s.reply(start, model, blocksText(m.content));
          for (const t of toolCalls(m.content)) s.tool(start, toolName(t.name), toolInput(t.args));
          for (const t of m.tool_calls || []) s.tool(start, toolName(t.function?.name), toolInput(t.function?.arguments));
        }
      }
      if (end > start && end - start < 10 * 60000) s.event(end);
      s.end();
    };
    if (!substance) return emit; // no content: a transcript of the session may still have it
    emit();
    stats.cli++;
    return true;
  } catch { stats.unreadable++; } finally { db.close(); }
  return false;
}

// ---------- C. transcripts ----------
async function readTranscript(file, sid, parentId, ctx, split, stats, starts) {
  const rows = [];
  for await (const r of readJsonl(file, stats)) rows.push(r);
  if (!rows.length) return false;
  let ts = 0;
  for (const r of rows) { const m = blocksText(r?.message?.content ?? r?.content).match(/<timestamp>([^<]+)<\/timestamp>/); if (m && toMs(m[1].trim())) { ts = toMs(m[1].trim()); break; } }
  if (!ts && parentId && starts.has(parentId)) ts = starts.get(parentId); // subagent: its parent's start
  if (!ts) { try { const st = fs.statSync(file); ts = st.birthtimeMs > 1e12 ? st.birthtimeMs : st.mtimeMs; stats.fileDated++; } catch { return false; } }
  starts.set(sid, ts);
  const t0 = ts;
  // dry: only tell whether the transcript has something of substance in the year (nothing is counted)
  const replay = dry => {
    const s = dry ? null : split.session({ id: sid, parentId, isSub: !!parentId, entry: 'cli' });
    let at = t0, substance = false;
    for (const r of rows) {
      const role = r?.role ?? r?.message?.role;
      const content = r?.message?.content ?? r?.content;
      const tag = blocksText(content).match(/<timestamp>([^<]+)<\/timestamp>/);
      if (tag && toMs(tag[1].trim())) at = toMs(tag[1].trim());
      const y = inYear(at, ctx.year);
      if (role === 'user') {
        const q = userQuery(blocksText(content));
        if (q && y) substance = true;
        if (q && !dry) s.prompt(at, q);
      } else if (role === 'assistant') {
        const calls = toolCalls(content);
        if (y && (blocksText(content).trim() || calls.length)) substance = true;
        if (dry) continue;
        s.reply(at, 'unknown', blocksText(content));
        for (const t of calls) s.tool(at, toolName(t.name), toolInput(t.args));
      }
    }
    if (!dry) s.end();
    return substance;
  };
  if (!replay(true)) return () => replay(false); // no content: another copy may still have it
  replay(false);
  stats.transcripts++;
  return true;
}

export async function collect(ctx) {
  const P = ctx.paths;
  const split = new Split(ctx);
  const seen = new Set();
  const deferred = new Map(); // session id → replay of a copy without content, used if no layer has a better one
  const take = (sid, r) => { if (r === true) seen.add(sid); else if (typeof r === 'function' && !deferred.has(sid)) deferred.set(sid, r); };
  const starts = new Map(); // session id → start, for undated subagent transcripts
  const stats = { ide: 0, cli: 0, transcripts: 0, unreadable: 0, undated: 0, fileDated: 0, tokenBubbles: 0, cancelledTools: 0, bad: 0 };
  // A. IDE user dirs (macOS Application Support, %APPDATA%, ~/.config)
  for (const userDir of P.existing(P.vscodeUserDir('Cursor'))) {
    try { await readIde(userDir, ctx, split, seen, deferred, stats, starts); } catch { stats.unreadable++; }
  }
  // B + C under ~/.cursor (and ~/.config/cursor for some Linux builds of cursor-agent)
  const roots = ctx.homes('cursor', [P.join('.cursor'), path.join(P.xdgConfig, 'cursor')]);
  const yearStart = new Date(ctx.year, 0, 1).getTime();
  for (const root of roots) {
    const stores = [
      ...walk(path.join(root, 'chats'), n => n === 'store.db', { maxDepth: 2 }).map(f => ({ f, entry: 'cli' })),
      ...walk(path.join(root, 'acp-sessions'), n => n === 'store.db', { maxDepth: 1 }).map(f => ({ f, entry: 'acp' })),
    ];
    for (const { f, entry } of stores) {
      const sid = path.basename(path.dirname(f));
      if (seen.has(sid)) continue;
      try { if (fs.statSync(f).mtimeMs < yearStart) continue; } catch { continue; }
      take(sid, await readStore(f, sid, entry, ctx, split, stats, starts));
    }
  }
  for (const root of roots) {
    for (const f of walk(path.join(root, 'projects'), (n, p) => n.endsWith('.jsonl') && /[\\/]agent-transcripts[\\/]/.test(p), { maxDepth: 5 })) {
      const rel = f.split(/[\\/]agent-transcripts[\\/]/)[1].split(/[\\/]/);
      const isSub = rel.length === 3 && rel[1] === 'subagents';
      const sid = path.basename(f, '.jsonl');
      const parentId = isSub ? rel[0] : null;
      if (seen.has(sid)) continue;
      try { if (fs.statSync(f).mtimeMs < yearStart) continue; } catch { continue; }
      take(sid, await readTranscript(f, sid, parentId, ctx, split, stats, starts));
    }
  }
  for (const [sid, replay] of deferred) if (!seen.has(sid)) replay();
  const notes = [
    'Low confidence: Cursor formats were taken from third-party parsers and synthetic fixtures, not from live data.',
    'Cursor keeps billed token usage on its servers; local token counts are almost always zero, so Cursor tokens and cost are mostly missing.',
  ];
  if (stats.cli || stats.transcripts) notes.push('cursor-agent stores and transcripts have no per-message times: messages are placed at the session start (or a file date), so hours are undercounted.');
  if (stats.fileDated) notes.push(`${stats.fileDated} transcripts were dated by their file time.`);
  if (stats.unreadable || stats.bad) notes.push(`Skipped ${stats.unreadable} unreadable stores and ${stats.bad} malformed lines.`);
  const parts = split.result();
  for (const p of Object.values(parts)) p.extra.cursor = stats;
  const firstDay = Object.values(parts).flatMap(p => Object.entries(p.A.days).filter(([, d]) => d.prompts || d.msgs || d.tokens).map(([k]) => k)).sort()[0] || null;
  return { parts, coverage: { firstDay, partial: false }, notes };
}
