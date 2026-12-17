// Kimi Code (TS rewrite, `~/.kimi-code`, `KIMI_CODE_HOME`) and the older Python Kimi CLI (`~/.kimi`, `KIMI_SHARE_DIR`).
//   Kimi Code: sessions/<wd_…>/session_<id>/state.json + agents/<agent>/wire.jsonl (agent `main` is the session itself,
//              other agents are subagents)
//   Kimi CLI:  sessions/<md5(workdir)>/<id>/wire.jsonl, work dirs listed in kimi.json
// Both live under the home folder on every OS.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Split } from '../lib/via.mjs';
import { readJson, readJsonl, walk } from '../lib/io.mjs';

export const id = 'kimi';
export const label = 'Kimi Code';
export const brand = 'Kimi';

const modelId = v => (typeof v === 'string' && v ? v.replace(/^kimi-code\//, '') : undefined);

function visible(content) {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.filter(b => b?.type === 'text').map(b => b.text).join('\n') : '';
}

const TOOLS = {
  Shell: 'Bash', ReadFile: 'Read', ReadMediaFile: 'Read', StrReplaceFile: 'Edit', WriteFile: 'Write',
  Grep: 'Grep', Glob: 'Glob', ListFiles: 'LS', FetchURL: 'WebFetch', SearchWeb: 'WebSearch', Task: 'Agent', AgentTask: 'Agent',
  TodoList: 'TodoWrite', SetTodoList: 'TodoWrite', LoadSkill: 'Skill',
};

function recordTool(s, ts, name, a = {}) {
  if (!name) return;
  // old StrReplaceFile: { path, edit: {old, new} | [{old, new}] }
  const edits = [a.edit].flat().filter(e => typeof e?.new === 'string');
  s.tool(ts, TOOLS[name] || name, {
    command: a.command, file_path: a.path ?? a.file_path, content: a.content,
    new_string: a.new_string ?? (edits.length ? edits.map(e => e.new).join('\n') : undefined),
    skill: a.skill ?? a.skill_name ?? a.name, subagent_type: a.subagent_type ?? a.agent_type ?? a.subagent_name,
  });
}

function usage(p) {
  const usd = p.usd ?? p.cost?.total;
  return {
    input: p.inputOther ?? p.input_other ?? 0, output: p.output ?? 0,
    cacheRead: p.inputCacheRead ?? p.input_cache_read ?? 0, cacheWrite: p.inputCacheCreation ?? p.input_cache_creation ?? 0,
    reasoning: p.reasoning ?? 0, usd: typeof usd === 'number' && usd > 0 ? usd : undefined,
  };
}

const isDir = p => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

export async function collect(ctx) {
  const { year, paths: P } = ctx;
  const split = new Split(ctx);
  const inYear = ts => ts && new Date(ts).getFullYear() === year;
  const st = { bad: 0, unreadable: 0, sessions: 0, legacy: 0, contextOnly: 0, subs: 0 };
  const homes = ctx.homes('kimi', [P.envDir('KIMI_CODE_HOME', '.kimi-code'), P.envDir('KIMI_SHARE_DIR', '.kimi')]);
  const visited = new Set();
  const bare = sid => String(sid).replace(/^session_/, '');

  // ---- Kimi Code: <home>/sessions/<wd>/<session>/agents/<agent>/wire.jsonl
  let modern = [], legacyFiles = [];
  for (const h of homes) {
    for (const f of walk(path.join(h, 'sessions'), n => n === 'wire.jsonl' || n.startsWith('context'), { maxDepth: 5 })) {
      const parent = path.dirname(f);
      if (path.basename(path.dirname(parent)) === 'agents') { if (path.basename(f) === 'wire.jsonl') modern.push(f); }
      else legacyFiles.push({ home: h, file: f });
    }
  }
  // The same session can sit in two homes (the standard one and a launcher's copy): keep the session folder with the
  // most wire data (Kimi Code), the biggest wire.jsonl (Kimi CLI).
  const size = f => { try { return fs.statSync(f).size; } catch { return 0; } };
  const sessDirOf = f => path.dirname(path.dirname(path.dirname(f)));
  const dirSize = new Map(), bestDir = new Map();
  for (const f of modern) dirSize.set(sessDirOf(f), (dirSize.get(sessDirOf(f)) || 0) + size(f));
  for (const [d, n] of dirSize) { const b = bestDir.get(path.basename(d)); if (!b || n > b.n) bestDir.set(path.basename(d), { d, n }); }
  st.copies = dirSize.size - bestDir.size;
  modern = modern.filter(f => bestDir.get(path.basename(sessDirOf(f))).d === sessDirOf(f));
  legacyFiles = legacyFiles.map(x => ({ ...x, n: size(x.file) })).sort((a, b) => b.n - a.n);
  // main agent first, so subagents find their parent's via label
  modern.sort((a, b) => (path.basename(path.dirname(a)) === 'main' ? 0 : 1) - (path.basename(path.dirname(b)) === 'main' ? 0 : 1) || a.localeCompare(b));

  for (const file of modern) {
    const agentDir = path.dirname(file), agent = path.basename(agentDir);
    const sessDir = path.dirname(path.dirname(agentDir));
    const state = readJson(path.join(sessDir, 'state.json'));
    if (!state) st.unreadable++;
    const sessionId = state?.id || path.basename(sessDir);
    const isSub = agent !== 'main';
    const meta = isSub
      ? { id: `${sessionId}/${agent}`, parentId: sessionId, isSub: true, cwd: state?.cwd, entry: 'cli' }
      : { id: sessionId, cwd: state?.cwd, entry: 'cli' };
    let s = null, currentModel;
    const open = () => (s ||= split.session(meta));
    const seenMessages = new Set(), seenTools = new Set(), seenPrompts = new Set();
    const stats = { bad: 0 };
    for await (const item of readJsonl(file, stats)) {
      if (item.type === 'llm.request') currentModel = modelId(item.model) || currentModel;
      const ts = item.time;
      if (!inYear(ts)) continue;
      switch (item.type) {
        case 'turn.prompt': {
          if (item.origin?.kind !== 'user') break; // 'task' etc. = prompts written by the agent itself
          if (item.promptId) { if (seenPrompts.has(item.promptId)) break; seenPrompts.add(item.promptId); }
          const hasImage = Array.isArray(item.input) && item.input.some(b => b?.type === 'image_url' || b?.type === 'image');
          const text = visible(item.input);
          if (text.trim() || hasImage) open().prompt(ts, text || '[Image attachment]');
          break;
        }
        case 'agent.message.appended': {
          const message = item.message?.message, mid = item.message?.meta?.messageId;
          if (message?.role !== 'assistant') break;
          if (mid) { if (seenMessages.has(mid)) break; seenMessages.add(mid); }
          open().reply(ts, currentModel, visible(message.content));
          break;
        }
        case 'usage.record':
          // Kimi Code also writes cumulative `usageScope: "session"` records; only per-turn ones are deltas.
          if (item.usageScope && item.usageScope !== 'turn') break;
          open().event(ts);
          s.usage(ts, modelId(item.model) ?? currentModel, usage(item.usage ?? {}));
          break;
        case 'context.append_loop_event': {
          const ev = item.event;
          if (ev?.type === 'tool.call') {
            if (ev.toolCallId) { if (seenTools.has(ev.toolCallId)) break; seenTools.add(ev.toolCallId); }
            recordTool(open(), ts, ev.name, ev.args ?? {});
          } else if (['tool.result', 'step.begin', 'step.end'].includes(ev?.type)) s?.event(ts);
          break;
        }
        case 'turn.ended':
          s?.event(ts);
          if (item.reason === 'cancelled') s?.interrupt(ts);
          break;
      }
    }
    st.bad += stats.bad || 0;
    if (s) { s.end(); if (isSub) st.subs++; else st.sessions++; }
    if (!isSub) visited.add(bare(sessionId));
  }

  // ---- Kimi CLI (legacy): <home>/sessions/<md5(workdir)>/<id>/wire.jsonl
  const workdirs = new Map();
  for (const h of new Set(legacyFiles.map(x => x.home))) {
    const index = readJson(path.join(h, 'kimi.json'));
    for (const item of index?.work_dirs ?? []) if (typeof item?.path === 'string') workdirs.set(createHash('md5').update(item.path).digest('hex'), item.path);
  }
  const dated = new Set();
  for (const { file } of legacyFiles) {
    if (path.basename(file) !== 'wire.jsonl') continue;
    const sessionId = path.basename(path.dirname(file));
    if (dated.has(sessionId)) { st.copies++; continue; } // a bigger copy in another home was read already
    dated.add(sessionId);
    if (visited.has(bare(sessionId))) continue; // migrated into Kimi Code
    const cwd = workdirs.get(path.basename(path.dirname(path.dirname(file))));
    let s = null, parts = [], pendingTool = null;
    const seenUsage = new Set();
    const flush = () => {
      if (!pendingTool) return;
      let args; try { args = JSON.parse(pendingTool.argumentsJson || '{}'); } catch { args = {}; }
      recordTool(s, pendingTool.ts, pendingTool.name, args ?? {});
      pendingTool = null;
    };
    const stats = { bad: 0 };
    for await (const item of readJsonl(file, stats)) {
      const ts = Math.round((item.timestamp || 0) * 1000);
      if (!inYear(ts)) continue;
      const { type, payload = {} } = item.message ?? {};
      if (!type) continue;
      if (!s && !['TurnBegin', 'StatusUpdate', 'ToolCall'].includes(type)) continue;
      s ||= split.session({ id: sessionId, cwd, entry: 'cli' });
      if (type !== 'ToolCallPart') flush();
      switch (type) {
        case 'TurnBegin': s.prompt(ts, visible(payload.user_input)); break;
        case 'StepBegin': parts = []; s.event(ts); break;
        case 'ContentPart': if (payload.type === 'text') parts.push(payload.text); s.event(ts); break;
        case 'ToolCall': pendingTool = { ts, name: payload.function?.name, argumentsJson: payload.function?.arguments ?? '' }; break;
        case 'ToolCallPart': if (pendingTool) pendingTool.argumentsJson += payload.arguments_part ?? ''; break;
        case 'StatusUpdate':
          if (!payload.token_usage || (payload.message_id && seenUsage.has(payload.message_id))) break;
          seenUsage.add(payload.message_id);
          s.reply(ts, 'unknown', parts.join(''));
          parts = [];
          s.usage(ts, 'unknown', usage(payload.token_usage));
          break;
        default: s.event(ts);
      }
    }
    st.bad += stats.bad || 0;
    if (s) { flush(); s.end(); st.legacy++; st.sessions++; }
  }
  for (const { file } of legacyFiles) {
    const sid = path.basename(path.dirname(file));
    if (path.basename(file).startsWith('context') && !dated.has(sid) && !visited.has(bare(sid))) { dated.add(sid); st.contextOnly++; }
  }

  const parts = split.result();
  const days = Object.values(parts).flatMap(r => Object.keys(r.A.days || {})).sort();
  const notes = [];
  if (!homes.length) notes.push('No Kimi Code or Kimi CLI data directory found.');
  else if (!st.sessions) notes.push(`No Kimi sessions in ${year}.`);
  if (st.legacy) notes.push('Old Kimi CLI wire.jsonl has tokens but no model name: those tokens stay unpriced.');
  if (st.contextOnly) notes.push(`${st.contextOnly} old Kimi CLI sessions have only context.jsonl without timestamps: not counted.`);
  if (st.copies) notes.push(`${st.copies} duplicate Kimi session(s) in another home skipped (one copy per session id).`);
  if (st.bad || st.unreadable) notes.push(`Skipped ${st.bad} bad JSON lines, ${st.unreadable} unreadable state files.`);
  return { parts, coverage: { firstDay: days[0] || null, partial: false }, notes };
}
