// Grok Build CLI: `$GROK_HOME` or `~/.grok` (same on every OS).
//   sessions/<url-encoded cwd>/<session id>/summary.json    — id, cwd, model, dates
//                                         /updates.jsonl   — ACP session updates (prompts, replies, tool calls, turns)
//                                         /usage.json      — per-turn token usage with costUsdTicks (1 tick = 1e-10 USD)
//                                         /chat_history.jsonl, rewind_points.jsonl — older runs without updates
//   agent-host/sessions/<session id>/usage.json            — usage written by the agent host (newer builds)
import fs from 'node:fs';
import path from 'node:path';
import { dataDays } from '../lib/agg.mjs';
import { Split } from '../lib/via.mjs';
import { readJson } from '../lib/io.mjs';

export const id = 'grok';
export const label = 'Grok Build';
export const brand = 'Grok';

const TOOLS = {
  run_terminal_command: 'Bash', run_command: 'Bash', bash: 'Bash', read_file: 'Read', search_replace: 'Edit', edit_file: 'Edit',
  apply_patch: 'Edit', write: 'Write', write_file: 'Write', grep: 'Grep', glob: 'Glob', list_dir: 'LS', web_search: 'WebSearch',
  x_search: 'WebSearch', web_fetch: 'WebFetch', spawn_subagent: 'Agent', load_skill: 'Skill', todo_write: 'TodoWrite',
};

// Wrappers a host (or Grok itself) injects into the user turn; they are not typed by a human.
const WRAPPERS = /<(system_instructions|system-reminder)>[\s\S]*?<\/\1>/g;

const dirs = root => { try { return fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name); } catch { return []; } };

// Only LF ends a record: the Rust writer keeps U+2028/U+2029 literal inside JSON strings, which readline would split on.
async function* jsonLines(file, issues) {
  const parse = line => { try { return JSON.parse(line); } catch { issues.lines++; return null; } };
  let tail = '';
  try {
    for await (const chunk of fs.createReadStream(file, { encoding: 'utf8' })) {
      const lines = (tail + chunk).split('\n');
      tail = lines.pop();
      for (const line of lines) if (line.trim()) yield parse(line);
    }
    if (tail.trim()) yield parse(tail);
  } catch (e) { if (e.code !== 'ENOENT') issues.files++; }
}

function readTool(update) {
  const meta = update._meta?.['x.ai/tool'];
  const raw = update.rawInput ?? {};
  let name = meta?.name ?? (update._meta?.backend ? raw.variant : undefined) ?? update.title;
  let a = raw;
  if (name === 'use_tool' && typeof raw.tool_name === 'string') { name = raw.tool_name; a = raw.tool_input ?? raw; }
  if (meta?.kind === 'mcp' && meta.namespace && !['builtin', 'native', 'x.ai'].includes(meta.namespace)) name = `mcp__${meta.namespace}__${name}`;
  return {
    name: TOOLS[name] || name,
    args: {
      command: a.command, file_path: a.file_path ?? a.target_file ?? a.path, content: a.content, new_string: a.new_string,
      skill: a.skill ?? a.name, subagent_type: a.subagent_type ?? a.agent_type,
    },
  };
}

// inputTokens includes cache reads and cache writes (OpenAI style): keep only the uncached remainder.
function addUsage(events, usage, ts, fallback) {
  if (!ts || !usage) return;
  const byModel = Object.entries(usage.modelUsage ?? {});
  for (const [model, u] of byModel.length ? byModel : [[usage.primaryModelId || fallback, usage]]) {
    if (!u.totalTokens && !(u.inputTokens || u.outputTokens || u.costUsdTicks)) continue;
    const cacheRead = u.cachedReadTokens || 0, cacheWrite = u.cacheCreationTokens || 0;
    events.push({ type: 'usage', ts, model: model || 'unknown', usage: {
      input: Math.max(0, (u.inputTokens || 0) - cacheRead - cacheWrite), output: u.outputTokens || 0,
      cacheRead, cacheWrite, reasoning: u.reasoningTokens || 0,
      usd: Number.isSafeInteger(u.costUsdTicks) && u.costUsdTicks > 0 ? u.costUsdTicks / 1e10 : undefined,
    } });
  }
}

const timestamp = v => (typeof v === 'number' ? (v >= 1e12 ? v : v * 1000) : Date.parse(v));

async function readEvents(dir, summary, usage, issues) {
  const events = [];
  const prompts = new Map(); // promptIndex → { ts, chunks[] }
  const replies = new Map();
  const seenTools = new Set();
  const updateUsage = new Map();
  let model = summary.current_model_id;
  for await (const row of jsonLines(path.join(dir, 'updates.jsonl'), issues)) {
    const update = row?.params?.update;
    if (!update) continue;
    const meta = row.params._meta || {};
    const ts = meta.agentTimestampMs || timestamp(row.timestamp);
    if (!ts) continue;
    const msg = update.content?.text;
    switch (update.sessionUpdate) {
      case 'user_message_chunk': {
        const u = update._meta || {};
        model = u.modelId || model;
        if (u.syntheticPrompt || u.hideFromScrollback || typeof msg !== 'string') break;
        const key = u.promptIndex ?? ts;
        const p = prompts.get(key) || { ts, chunks: [] };
        p.chunks.push(msg);
        prompts.set(key, p);
        break;
      }
      case 'agent_message_chunk': {
        if (typeof msg !== 'string' || !msg.length) break;
        const key = meta.chunkId ? `${meta.promptId ?? ''}:${meta.chunkId}` : ts;
        const old = replies.get(key);
        if (old) old.text += msg; else replies.set(key, { type: 'reply', ts, model, text: msg });
        break;
      }
      case 'tool_call':
        if (update.toolCallId) { if (seenTools.has(update.toolCallId)) break; seenTools.add(update.toolCallId); }
        events.push({ type: 'tool', ts, ...readTool(update) });
        break;
      case 'turn_completed':
        events.push({ type: meta.cancelTrigger === 'user' ? 'interrupt' : 'event', ts });
        if (update.usage) updateUsage.set(update.prompt_id ?? ts, { ts, model, usage: update.usage });
        break;
      case 'agent_thought_chunk':
      case 'tool_call_update':
        events.push({ type: 'event', ts });
        break;
    }
  }
  for (const p of prompts.values()) {
    const text = p.chunks.map(c => c.replace(WRAPPERS, '').trim()).filter(Boolean).join('\n');
    if (text) events.push({ type: 'prompt', ts: p.ts, text });
  }
  events.push(...[...replies.values()].filter(e => e.text.trim()));
  if (usage?.turns?.length) {
    const turns = new Map(usage.turns.map(t => [t.turnNumber ?? t.endedAt, t]));
    for (const t of turns.values()) addUsage(events, t, timestamp(t.endedAt), model);
  } else if (updateUsage.size) {
    for (const u of updateUsage.values()) addUsage(events, u.usage, u.ts, u.model);
  } else if (usage?.session) addUsage(events, usage.session, timestamp(usage.updatedAt), model);

  // Older runs can have chat history without ACP updates: use the session dates as bounds and rewind points
  // for prompt times.
  if (!events.some(e => e.type === 'reply' || e.type === 'tool')) {
    const rewind = new Map();
    for await (const p of jsonLines(path.join(dir, 'rewind_points.jsonl'), issues)) if (p?.created_at) rewind.set(p.prompt_index, timestamp(p.created_at));
    const start = timestamp(summary.created_at);
    const end = timestamp(summary.last_active_at || summary.updated_at);
    let at = start;
    const hadPrompts = prompts.size > 0;
    for await (const m of jsonLines(path.join(dir, 'chat_history.jsonl'), issues)) {
      if (m?.type === 'user' && !m.synthetic_reason && m.prompt_index != null) {
        at = rewind.get(m.prompt_index) || start;
        if (hadPrompts) continue;
        const text = (typeof m.content === 'string' ? m.content
          : (m.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n')).replace(WRAPPERS, '').trim();
        if (text) events.push({ type: 'prompt', ts: at, text });
      } else if (m?.type === 'assistant' && typeof m.content === 'string' && m.content.trim()) {
        events.push({ type: 'reply', ts: end || at, model: m.model_id || model, text: m.content });
      }
    }
  }
  return events;
}

export async function collect(ctx) {
  const { year, paths: P } = ctx;
  const split = new Split(ctx);
  const inYear = ts => ts && new Date(ts).getFullYear() === year;
  const issues = { files: 0, lines: 0 };
  const st = { sessions: 0, empty: 0, withUsage: 0, hostUsage: 0 };
  const homes = ctx.homes('grok', [P.envDir('GROK_HOME', '.grok')]);
  const seen = new Set();
  for (const home of homes) {
    const root = path.join(home, 'sessions');
    for (const project of dirs(root)) {
      for (const sid of dirs(path.join(root, project))) {
        const dir = path.join(root, project, sid);
        try {
          const summary = readJson(path.join(dir, 'summary.json'));
          const sessionId = summary?.info?.id;
          if (!sessionId || seen.has(sessionId)) continue;
          seen.add(sessionId);
          let usage = readJson(path.join(dir, 'usage.json'));
          if (!usage) { usage = readJson(path.join(home, 'agent-host', 'sessions', sessionId, 'usage.json')); if (usage) st.hostUsage++; }
          const events = (await readEvents(dir, summary, usage, issues)).filter(e => inYear(e.ts)).sort((a, b) => a.ts - b.ts);
          if (!events.some(e => ['prompt', 'reply', 'tool', 'usage'].includes(e.type))) {
            if (inYear(timestamp(summary.created_at))) st.empty++;
            continue;
          }
          st.sessions++;
          if (events.some(e => e.type === 'usage')) st.withUsage++;
          const s = split.session({ id: sessionId, cwd: summary.info.cwd, entry: summary.session_kind === 'headless' ? 'exec' : 'cli' }); // grok -p
          for (const e of events) {
            switch (e.type) {
              case 'prompt': s.prompt(e.ts, e.text); break;
              case 'reply': s.reply(e.ts, e.model, e.text); break;
              case 'tool': s.tool(e.ts, e.name, e.args); break;
              case 'usage': s.event(e.ts); s.usage(e.ts, e.model, e.usage); break;
              case 'interrupt': s.event(e.ts); s.interrupt(e.ts); break;
              default: s.event(e.ts);
            }
          }
          s.end();
        } catch { issues.files++; }
      }
    }
  }

  const parts = split.result();
  const days = dataDays(parts);
  const notes = [];
  if (!homes.length) notes.push('Grok Build home (~/.grok) not found.');
  else if (!st.sessions) notes.push(`No Grok Build sessions in ${year}.`);
  if (st.empty) notes.push(`${st.empty} session folders without prompts, replies or usage skipped.`);
  if (st.sessions) notes.push('Tokens and USD come from usage.json (per turn, costUsdTicks); cache is subtracted from input, reasoning is inside output.');
  if (st.hostUsage) notes.push(`${st.hostUsage} sessions took usage from agent-host/sessions.`);
  if (issues.files || issues.lines) notes.push(`Skipped ${issues.files} unreadable files or sessions, ${issues.lines} bad JSONL lines.`);
  return { parts, coverage: { firstDay: days[0] || null, partial: false }, notes };
}
