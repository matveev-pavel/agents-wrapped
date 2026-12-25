// Shared reader of the "classic" Cline task format, also used by its forks Roo Code and the old Kilo Code extension:
//   <root>/tasks/<taskId>/ui_messages.json            everything shown in the chat, with ms timestamps (main source)
//   <root>/tasks/<taskId>/api_conversation_history.json  what went to the model (no timestamps, no tokens)
//   <root>/tasks/<taskId>/task_metadata.json          Cline: model_usage[] (the only place with the model id)
//   <root>/tasks/<taskId>/history_item.json            Roo / Kilo: workspace, parentTaskId, mode
//   <root>/state/taskHistory.json                      Cline: cwdOnTaskInitialization per task
// Not a collector itself (files starting with `_` are skipped by the loader).
import fs from 'node:fs';
import path from 'node:path';
import { readJson } from '../lib/io.mjs';

// Tool names in ui_messages `say|ask: "tool"` → canonical.
const UI_TOOLS = {
  readFile: 'Read', fetchInstructions: 'Read',
  editedExistingFile: 'Edit', appliedDiff: 'Edit', insertContent: 'Edit', searchAndReplace: 'Edit', fileDeleted: 'Edit',
  newFileCreated: 'Write',
  searchFiles: 'Grep', codebaseSearch: 'Grep', listCodeDefinitionNames: 'Grep',
  listFilesTopLevel: 'LS', listFilesRecursive: 'LS',
  webFetch: 'WebFetch', webSearch: 'WebSearch',
  newTask: 'Agent', useSkill: 'Skill', skill: 'Skill', updateTodoList: 'TodoWrite',
};

const parse = s => { try { return JSON.parse(s); } catch { return null; } };
const num = v => (Number.isFinite(v) ? v : 0);

// All task folders under each root; one entry per task id (the copy with the longest ui_messages.json wins).
// roots: [{ dir, entry, ... }] — dir contains `tasks/`.
export function findTasks(roots) {
  const byId = new Map();
  for (const root of roots) {
    const tdir = path.join(root.dir, 'tasks');
    let names = []; try { names = fs.readdirSync(tdir); } catch { continue; }
    for (const id of names) {
      const ui = path.join(tdir, id, 'ui_messages.json');
      let size = 0; try { size = fs.statSync(ui).size; } catch { continue; }
      const prev = byId.get(id);
      if (!prev || size > prev.size) byId.set(id, { id, dir: path.join(tdir, id), root, size });
    }
  }
  return [...byId.values()];
}

// Cline: state/taskHistory.json → Map(id → cwdOnTaskInitialization). Roo/Kilo: tasks/_index.json entries → workspace.
export function taskIndex(rootDir) {
  const out = new Map();
  const hist = readJson(path.join(rootDir, 'state', 'taskHistory.json'));
  if (Array.isArray(hist)) for (const h of hist) if (h?.id) out.set(String(h.id), h);
  const idx = readJson(path.join(rootDir, 'tasks', '_index.json'));
  for (const h of idx?.entries || []) if (h?.id && !out.has(String(h.id))) out.set(String(h.id), h);
  return out;
}

function toolEvent(s, ts, info) {
  if (!info) return;
  if (info.tool) {
    const name = UI_TOOLS[info.tool] || info.tool;
    s.tool(ts, name, { file_path: info.path, content: info.tool === 'newFileCreated' ? info.content : undefined, subagent_type: info.mode });
  }
}

// Roo writes `<model>id</model>` into the environment details of every request; Cline does not.
function modelsFromApiHistory(api) {
  const out = [];
  if (!Array.isArray(api)) return out;
  for (const m of api) {
    if (m?.role !== 'user' || !Array.isArray(m.content)) continue;
    for (const b of m.content) {
      const t = b?.type === 'text' ? b.text : null;
      const hit = t && t.match(/<model>([^<\n]{1,200})<\/model>/);
      if (hit) { out.push({ ts: m.ts || 0, model: hit[1].trim() }); break; }
    }
  }
  return out;
}

// Replays one task into a Split session. flavor: 'cline' (tokensIn excludes cache) or 'roo' (tokensIn includes it).
// Returns { ok, prompts, calls } or null if the task could not be read.
export function readTask(task) {
  const ui = readJson(path.join(task.dir, 'ui_messages.json'));
  if (!Array.isArray(ui) || !ui.length) return null;
  return {
    ui,
    api: readJson(path.join(task.dir, 'api_conversation_history.json')),
    meta: readJson(path.join(task.dir, 'task_metadata.json')),
    item: readJson(path.join(task.dir, 'history_item.json')),
  };
}

export function replayTask(s, data, { flavor }) {
  const { ui, api, meta } = data;
  // Model at a moment: Cline's task_metadata.model_usage, else Roo's <model> tags (in request order).
  const usage = (Array.isArray(meta?.model_usage) ? meta.model_usage : [])
    .filter(u => u?.model_id).map(u => ({ ts: u.ts || 0, model: u.model_id })).sort((a, b) => a.ts - b.ts);
  const tagged = usage.length ? [] : modelsFromApiHistory(api);
  const timed = tagged.length && tagged.every(t => t.ts);
  let callNo = 0;
  const modelAt = ts => {
    if (usage.length) { let m = usage[0].model; for (const u of usage) if (u.ts <= ts) m = u.model; return m; }
    if (tagged.length) {
      if (timed) { let m = tagged[0].model; for (const t of tagged) if (t.ts <= ts) m = t.model; return m; }
      return tagged[Math.min(callNo, tagged.length - 1)].model;
    }
    return 'unknown';
  };

  const calls = ui.filter(m => m?.say === 'api_req_started' && !m.partial).map(m => parse(m.text)).filter(Boolean);
  // Roo / Kilo: tokensIn includes the cache (apiProtocol is present on newer versions); very old forks wrote Cline's
  // semantics, so without apiProtocol trust it only if tokensIn ≥ cache in every call.
  const includesCache = flavor === 'roo' && (calls.some(c => c.apiProtocol)
    || calls.every(c => num(c.tokensIn) >= num(c.cacheReads) + num(c.cacheWrites)));
  const tokens = c => {
    const cr = num(c.cacheReads), cw = num(c.cacheWrites);
    return { input: includesCache ? Math.max(0, num(c.tokensIn) - cr - cw) : num(c.tokensIn), output: num(c.tokensOut), cacheRead: cr, cacheWrite: cw };
  };

  let prompts = 0, replies = 0;
  ui.forEach((m, i) => {
    if (!m || m.partial) return;
    const ts = m.ts;
    if (!Number.isFinite(ts)) return;
    const kind = m.say || m.ask;
    if (i === 0 && m.type === 'say' && (kind === 'text' || kind === 'task')) {
      s.prompt(ts, m.text || (m.images?.length ? '[image]' : '')); prompts++; return;
    }
    switch (kind) {
      case 'user_feedback':
        if (m.type === 'say') { s.prompt(ts, m.text || (m.images?.length ? '[image]' : '')); prompts++; } else s.event(ts);
        return;
      case 'api_req_started': {
        const c = parse(m.text) || {};
        const model = modelAt(ts);
        callNo++;
        const t = tokens(c);
        if (t.input || t.output || t.cacheRead || t.cacheWrite) {
          s.reply(ts, model, ''); replies++;
          s.usage(ts, model, { ...t, usd: c.cost > 0 ? c.cost : undefined, oneRequest: true });
        } else s.event(ts);
        if (c.cancelReason === 'user_cancelled') s.interrupt(ts);
        return;
      }
      case 'deleted_api_reqs': case 'subagent_usage': {
        // Calls cut from the context (deleted_api_reqs) and Cline subagents: tokens only, no extra reply.
        const c = parse(m.text) || {};
        s.usage(ts, modelAt(ts), { ...tokens(c), usd: c.cost > 0 ? c.cost : undefined });
        return;
      }
      case 'tool':
        toolEvent(s, ts, parse(m.text));
        return;
      case 'command':
        s.tool(ts, 'Bash', { command: m.text || '' });
        return;
      case 'use_mcp_server': {
        const j = parse(m.text) || {};
        const server = String(j.serverName || 'mcp').replace(/__/g, '_'), tool = j.toolName || j.uri || 'resource';
        s.tool(ts, `mcp__${server}__${tool}`, {});
        return;
      }
      case 'browser_action_launch':
        s.tool(ts, 'Browser', {});
        return;
      case 'use_subagents':
        s.tool(ts, 'Agent', { subagent_type: 'subagent' });
        return;
      default:
        s.event(ts);
    }
  });
  return { prompts, replies };
}
