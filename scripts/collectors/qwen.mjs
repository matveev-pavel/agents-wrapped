// Qwen Code collector (QwenLM/qwen-code, a Gemini CLI fork). Checked against the source (0.30.x) and one live 0.30.6 run.
//   Sessions: <runtime>/projects/<sanitized cwd>/chats/<sessionId>.jsonl — one ChatRecord per line, append-only, with
//   sidecars <sessionId>.{telemetry,title,cwd,…}.json next to it. projects/<slug>-<hash>/ without chats/ is memory, not chats.
//   <runtime> = QWEN_RUNTIME_DIR, else settings advanced.runtimeOutputDir, else QWEN_HOME, else ~/.qwen.
//   Tokens, first source that has rows for the session:
//     1. <runtime>/usage/token-usage-YYYY-MM.jsonl, one row per API call with the model the API actually answered with
//        (live: the chat said glm-5.1, the ledger glm-5.3) and background calls that never reach the chat
//        (source managed-auto-memory-extractor);
//     2. `qwen-code.api_response` telemetry events in the chat or in its <sessionId>.telemetry.json sidecar;
//     3. assistant.usageMetadata (older versions, or usage statistics turned off).
//   Background subagent transcripts (projects/*/subagents/) are not read: their calls are already in the parent's events.
//   Older versions kept Gemini-style single-file chats in <runtime>/tmp/<hash>/chats/*.json; those are read too.
import fs from 'node:fs';
import path from 'node:path';
import { dataDays } from '../lib/agg.mjs';
import { Split } from '../lib/via.mjs';
import { readJsonl, readJson, walk } from '../lib/io.mjs';

export const id = 'qwen';
export const label = 'Qwen Code';
export const brand = 'Qwen';

const TOOLS = {
  run_shell_command: 'Bash', exec: 'Bash', read_file: 'Read', read_many_files: 'Read', zoom_image: 'Read',
  edit: 'Edit', replace: 'Edit', notebook_edit: 'Edit', write_file: 'Write', grep_search: 'Grep', search_file_content: 'Grep',
  glob: 'Glob', list_directory: 'LS', web_search: 'WebSearch', google_web_search: 'WebSearch', web_fetch: 'WebFetch',
  agent: 'Agent', task: 'Agent', skill: 'Skill', todo_write: 'TodoWrite',
};
// Prompts Qwen itself counts as typed by a person (services/last-user-prompt-time.ts)
const PROMPT_SUBTYPES = new Set(['mid_turn_user_message', 'realtime_message', 'agent_mention']);
// Auth types whose output count already includes reasoning (telemetry/gen-ai-usage.ts outputIncludesThoughts)
const OUTPUT_HAS_THOUGHTS = new Set(['openai', 'openai-responses', 'qwen-oauth', 'qwen-subscription']);

function runtimeRoots(ctx) {
  const P = ctx.paths;
  const home = P.env.QWEN_HOME ? path.resolve(P.env.QWEN_HOME) : P.join('.qwen');
  const cands = [];
  if (P.env.QWEN_RUNTIME_DIR) cands.push(path.resolve(P.env.QWEN_RUNTIME_DIR));
  const custom = readJson(path.join(home, 'settings.json'))?.advanced?.runtimeOutputDir;
  if (typeof custom === 'string' && custom) cands.push(path.resolve(home, custom.replace(/^~(?=$|[\\/])/, P.home)));
  cands.push(home);
  return { home, roots: ctx.homes('qwen', cands) };
}

const textOf = parts => (Array.isArray(parts) ? parts.filter(p => p && typeof p.text === 'string' && !p.thought).map(p => p.text).join('') : '');

// Split a usage record into the four token buckets. input/prompt counts include the cached part.
function buckets({ input = 0, output = 0, cached = 0, thoughts = 0, total = 0, auth = null }) {
  const cacheRead = Math.min(cached, input);
  let out = output;
  const derived = total ? total - input : NaN;
  if (Number.isFinite(derived) && derived >= output && derived <= output + thoughts) out = derived;
  else if (!OUTPUT_HAS_THOUGHTS.has(auth)) out = output + thoughts;
  return { input: input - cacheRead, cacheRead, output: out, reasoning: thoughts };
}

function toolInput(name, args = {}) {
  return {
    command: args.command, file_path: args.file_path ?? args.absolute_path ?? args.path, file_paths: args.paths,
    content: args.content, new_string: args.new_string, skill: args.skill ?? args.name, subagent_type: args.subagent_type,
  };
}

// api_response events from a telemetry sidecar: ChatRecords ({type: 'system', subtype: 'ui_telemetry', systemPayload})
// or bare ui events.
async function sidecarEvents(file, stats) {
  const out = [];
  try { if (!fs.existsSync(file)) return out; } catch { return out; }
  for await (const r of readJsonl(file, stats)) {
    const e = r?.systemPayload?.uiEvent || r?.uiEvent || (r?.['event.name'] ? r : null);
    if (e?.['event.name'] === 'qwen-code.api_response') out.push(e);
  }
  return out;
}

// usage/token-usage-*.jsonl → Map sessionId → rows (one per API call, de-duplicated by id)
async function readLedger(roots, stats) {
  const bySession = new Map(), seen = new Set();
  for (const root of roots) {
    let names = [];
    try { names = fs.readdirSync(path.join(root, 'usage')).filter(n => /^token-usage-.*\.jsonl$/.test(n)); } catch {}
    for (const n of names) {
      for await (const r of readJsonl(path.join(root, 'usage', n), stats)) {
        if (!r?.sessionId) continue;
        const key = r.id || r.executionId;
        if (key) { if (seen.has(key)) continue; seen.add(key); }
        let rows = bySession.get(r.sessionId); if (!rows) bySession.set(r.sessionId, rows = []);
        rows.push(r);
      }
    }
  }
  return bySession;
}

async function readSession(file, ctx, split, stats, ledger) {
  const recs = [];
  for await (const r of readJsonl(file, stats)) {
    if (!r || typeof r !== 'object' || r.forkedFrom) continue; // /branch copies: counted in the source session
    recs.push(r);
  }
  if (!recs.length) return;
  const sid = recs.find(r => r.sessionId)?.sessionId || path.basename(file, '.jsonl');
  const cwd = recs.find(r => r.cwd)?.cwd || null;
  let parentId = null, sourceType = null, sourceId = null;
  for (const r of recs) {
    if (r.type !== 'system') continue;
    if (r.subtype === 'parent_session' && r.systemPayload?.parentSessionId) parentId = r.systemPayload.parentSessionId;
    if (r.subtype === 'session_source' && r.systemPayload?.sourceType) { sourceType = r.systemPayload.sourceType; sourceId = r.systemPayload.sourceId || null; }
  }
  const scheduled = sourceType === 'scheduled_task' || (sourceType === 'default' && String(sourceId || '').startsWith('scheduled_task_run:'));
  const entry = scheduled ? 'automation' : sourceType === 'vscode' ? 'vscode' : /^(agent|agent-host|standalone|default)$/.test(sourceType || '') ? 'serve' : 'cli';
  // parent_session: a sub-session started from another session; like a subagent it inherits the parent's label
  const isSub = !!parentId;
  if (sourceType) stats.sources[sourceType] = (stats.sources[sourceType] || 0) + 1;
  const s = split.session({ id: sid, cwd, parentId, isSub, entry });

  const events = recs.filter(r => r.type === 'system' && r.subtype === 'ui_telemetry' && r.systemPayload?.uiEvent?.['event.name'] === 'qwen-code.api_response');
  const side = await sidecarEvents(file.replace(/\.jsonl$/, '.telemetry.json'), stats);
  const rows = ledger.get(sid) || [];
  const useLedger = rows.length > 0;
  const useEvents = !useLedger && (events.length > 0 || side.length > 0);
  // The chat names the model that was asked for; the ledger the one that answered. One main model on each side: map it.
  const mains = new Set(rows.filter(r => !r.source || r.source === 'main').map(r => r.model).filter(Boolean));
  const asked = new Set(recs.filter(r => r.type === 'assistant' && r.model && !r.agentId && !r.isSidechain).map(r => r.model));
  const replyModel = m => (mains.size === 1 && asked.size === 1 ? [...mains][0] : m || 'unknown');
  if (useLedger) stats.ledgerSessions++;
  const seenExec = new Set();
  const hasTurnResult = recs.some(r => r.type === 'system' && r.subtype === 'turn_result');
  let auth = null;
  for (const r of recs) {
    const ts = Date.parse(r.timestamp);
    if (!ts) continue;
    if (r.agentId || r.isSidechain) { s.event(ts); continue; }
    if (r.type === 'user') {
      if (r.executionContext?.authType) auth = r.executionContext.authType;
      const human = (r.provenance === undefined || r.provenance === 'real_user') && (r.subtype === undefined || PROMPT_SUBTYPES.has(r.subtype));
      if (!human) { s.event(ts); continue; }
      const text = typeof r.systemPayload?.displayText === 'string' && r.systemPayload.displayText.trim() ? r.systemPayload.displayText : textOf(r.message?.parts);
      if (text.trim()) s.prompt(ts, text); else s.event(ts);
    } else if (r.type === 'assistant') {
      const text = textOf(r.message?.parts);
      s.reply(ts, replyModel(r.model), text);
      for (const p of r.message?.parts || []) {
        const fc = p?.functionCall;
        if (!fc?.name) continue;
        const name = fc.name.startsWith('mcp__') ? fc.name : TOOLS[fc.name] || fc.name;
        s.tool(ts, name, toolInput(name, fc.args || {}));
      }
      if (!useLedger && !useEvents && r.usageMetadata) {
        const u = r.usageMetadata;
        s.usage(ts, r.model || 'unknown', { oneRequest: true, ...buckets({ input: u.promptTokenCount || 0, output: u.candidatesTokenCount || 0,
          cached: u.cachedContentTokenCount || 0, thoughts: u.thoughtsTokenCount || 0, total: u.totalTokenCount || 0, auth }) });
      }
    } else if (r.type === 'tool_result') {
      s.event(ts);
      if (!hasTurnResult && r.toolCallResult?.status === 'cancelled') s.interrupt(ts);
    } else if (r.type === 'system') {
      const p = r.systemPayload || {};
      if (r.subtype === 'ui_telemetry' && p.uiEvent?.['event.name'] === 'qwen-code.api_response') {
        if (useEvents) apiEvent(p.uiEvent, ts);
      } else if (r.subtype === 'slash_command' && p.phase === 'invocation' && !p.hiddenInvocation && !p.sentToModel && p.rawCommand) {
        s.prompt(ts, String(p.rawCommand)); // built-in command handled by the CLI; custom ones reach the model as a user record
      } else if (r.subtype === 'turn_result' && p.state === 'cancelled' && p.cancelReason === 'user') {
        s.interrupt(ts); s.event(ts);
      }
    }
  }
  if (useEvents) for (const e of side) apiEvent(e, 0);
  if (useLedger) {
    for (const r of rows) {
      const ts = Date.parse(r.timestamp) || Date.parse(`${r.localDate}T12:00:00`);
      if (!ts) continue;
      s.usage(ts, r.model || 'unknown', buckets({ input: r.inputTokens || 0, output: r.outputTokens || 0, cached: r.cachedTokens || 0,
        thoughts: r.thoughtsTokens || 0, total: r.totalTokens || 0, auth: r.authType || auth }));
      if (r.source && r.source !== 'main') stats.background[r.source] = (stats.background[r.source] || 0) + 1;
    }
  }
  s.end();
  stats.sessions++;

  function apiEvent(e, ts) {
    const key = e.execution_id || e.response_id;
    if (key && seenExec.has(key)) return;
    if (key) seenExec.add(key);
    const ets = Date.parse(e['event.timestamp']) || ts;
    if (!ets) return;
    s.usage(ets, e.model || 'unknown', { oneRequest: true, ...buckets({ input: e.input_token_count || 0, output: e.output_token_count || 0,
      cached: e.cached_content_token_count || 0, thoughts: e.thoughts_token_count || 0, total: e.total_token_count || 0, auth: e.auth_type || auth }) });
    s.event(ets);
  }
}

// Older Qwen Code (Gemini CLI layout): tmp/<hash>/chats/session-*.json with { sessionId, messages: [...] }.
function readLegacy(file, split, stats) {
  const chat = readJson(file);
  if (!chat?.sessionId || !Array.isArray(chat.messages)) return;
  const s = split.session({ id: chat.sessionId, cwd: chat.cwd || null, entry: 'cli' });
  for (const m of chat.messages) {
    const ts = Date.parse(m?.timestamp);
    if (!ts) continue;
    const text = typeof m.content === 'string' ? m.content : textOf(m.content);
    if (m.type === 'user') { if (text.trim() && !/^\s*<(?:session|hook)_context>/.test(text)) s.prompt(ts, text); else s.event(ts); continue; }
    if (m.type !== 'qwen' && m.type !== 'gemini' && m.type !== 'assistant') { s.event(ts); continue; }
    s.reply(ts, m.model || 'unknown', text);
    const t = m.tokens;
    if (t) s.usage(ts, m.model || 'unknown', { oneRequest: true, input: Math.max(0, (t.input || 0) - (t.cached || 0)) + (t.tool || 0), cacheRead: t.cached || 0, output: (t.output || 0) + (t.thoughts || 0), reasoning: t.thoughts || 0 });
    for (const c of m.toolCalls || []) { const name = c.name?.startsWith('mcp__') ? c.name : TOOLS[c.name] || c.name; if (name) s.tool(ts, name, toolInput(name, c.args || {})); }
  }
  s.end();
  stats.legacy++;
}

export async function collect(ctx) {
  const split = new Split(ctx);
  const { home, roots } = runtimeRoots(ctx);
  const stats = { sessions: 0, legacy: 0, bad: 0, unreadable: 0, sources: {}, ledgerSessions: 0, background: {} };
  if (!roots.length) return { parts: {}, coverage: { firstDay: null, logsFrom: null }, notes: ['No Qwen Code data directory found (QWEN_RUNTIME_DIR, QWEN_HOME or ~/.qwen).'] };
  const yearStart = new Date(ctx.year, 0, 1).getTime();
  const seen = new Set();
  const ledger = await readLedger(roots, stats);
  for (const root of roots) {
    let projects = [];
    try { projects = fs.readdirSync(path.join(root, 'projects')); } catch {}
    for (const proj of projects) {
      const chats = path.join(root, 'projects', proj, 'chats');
      let names = [];
      try { names = fs.readdirSync(chats).filter(n => n.endsWith('.jsonl')); } catch { continue; }
      for (const n of names) {
        const file = path.join(chats, n);
        if (seen.has(n)) continue; // same session id found in two roots
        seen.add(n);
        try { if (fs.statSync(file).mtimeMs < yearStart) continue; } catch { continue; }
        try { await readSession(file, ctx, split, stats, ledger); } catch { stats.unreadable++; }
      }
    }
    for (const file of walk(path.join(root, 'tmp'), (n, p) => n.endsWith('.json') && /[\\/]chats[\\/][^\\/]+$/.test(p), { maxDepth: 3 })) {
      if (seen.has(path.basename(file))) continue;
      seen.add(path.basename(file));
      try { readLegacy(file, split, stats); } catch { stats.unreadable++; }
    }
  }
  const parts = split.result();
  for (const p of Object.values(parts)) p.extra.sources = stats.sources;
  const firstDay = dataDays(parts)[0] || null;
  const retention = readJson(path.join(home, 'settings.json'))?.general?.sessionRetention;
  const notes = [
    'Format checked against the Qwen Code source (0.30.x) and one live 0.30.6 session.',
    'Cache writes are not recorded by Qwen Code: they are counted as uncached input.',
    'Qwen models are billed in prompt-length tiers on Alibaba Cloud Model Studio, so they stay unpriced here.',
  ];
  if (stats.ledgerSessions) notes.push(`${stats.ledgerSessions} sessions take tokens and the answering model from usage/token-usage-*.jsonl (the chat records the requested model).`);
  const bg = Object.entries(stats.background).map(([k, n]) => `${n} ${k}`).join(', ');
  if (bg) notes.push(`Background API calls that never reach the chat are counted from the usage ledger: ${bg}.`);
  if (stats.legacy) notes.push(`${stats.legacy} sessions read from the older tmp/*/chats/*.json layout.`);
  if (stats.bad || stats.unreadable) notes.push(`Skipped ${stats.unreadable} unreadable files and ${stats.bad} malformed lines.`);
  if (retention?.enabled) notes.push(`Session retention is on (maxAge ${retention.maxAge || '30d'}): older chats were deleted.`);
  return {
    parts,
    coverage: {
      firstDay, logsFrom: retention?.enabled ? firstDay : null,
      retention: {
        setting: 'general.sessionRetention in ~/.qwen/settings.json (off by default; general.cleanupPeriodDays only prunes subagent transcripts)',
        howTo: 'If general.sessionRetention.enabled is true, set maxAge to "400d" or turn it off to keep a full year of sessions.',
      },
    },
    notes,
  };
}
