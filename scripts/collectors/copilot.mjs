// GitHub Copilot: the Copilot CLI and Copilot Chat in VS Code.
//  - CLI: `${COPILOT_HOME:-~/.copilot}/session-state/<sessionId>/events.jsonl` (+ rotated events.N.jsonl). Per-call
//    token events are ephemeral; the file keeps `session.shutdown.data.modelMetrics` (running session totals, input
//    INCLUDES cache) and `assistant.message.data.outputTokens`. Sessions before 0.0.342 sit in history-session-state/
//    in another format and are only counted in a note.
//  - VS Code: the editor core stores every chat in `<User>/workspaceStorage/<ws>/chatSessions/<id>.jsonl` (a mutation
//    log, VS Code ≥ 1.109) or `<id>.json` (older), plus `<User>/globalStorage/emptyWindowChatSessions/`. Per request it
//    keeps completionTokens (all calls) and promptTokens (last call only): VS Code input tokens are a lower bound.
import fs from 'node:fs';
import path from 'node:path';
import { Split } from '../lib/via.mjs';
import { readJson, readJsonl } from '../lib/io.mjs';
import { uriToPath, vscodeUserDirs } from './_vscode.mjs';

export const id = 'copilot';
export const label = 'GitHub Copilot';
export const brand = 'GitHub Copilot';

// ---------- tools ----------
const CLI_TOOLS = {
  bash: 'Bash', powershell: 'Bash', local_shell: 'Bash', shell: 'Bash', write_bash: 'Bash', read_bash: 'Bash',
  view: 'Read', read: 'Read', read_file: 'Read',
  edit: 'Edit', str_replace: 'Edit', str_replace_editor: 'Edit', apply_patch: 'Edit',
  create: 'Write', write: 'Write',
  grep: 'Grep', rg: 'Grep', glob: 'Glob', ls: 'LS',
  task: 'Agent', web_fetch: 'WebFetch', fetch: 'WebFetch', web_search: 'WebSearch', skill: 'Skill',
  update_todo: 'TodoWrite', todo_write: 'TodoWrite',
};
const VSC_TOOLS = {
  run_in_terminal: 'Bash', runInTerminal: 'Bash', copilot_runInTerminal: 'Bash',
  copilot_readFile: 'Read', read_file: 'Read', readFile: 'Read',
  copilot_findFiles: 'Glob', file_search: 'Glob', copilot_findTextInFiles: 'Grep', grep_search: 'Grep', copilot_searchCodebase: 'Grep', semantic_search: 'Grep',
  copilot_listDirectory: 'LS', list_dir: 'LS',
  copilot_applyPatch: 'Edit', apply_patch: 'Edit', copilot_replaceString: 'Edit', replace_string_in_file: 'Edit', copilot_multiReplaceString: 'Edit',
  multi_replace_string_in_file: 'Edit', copilot_insertEdit: 'Edit', insert_edit_into_file: 'Edit', copilot_editNotebook: 'Edit',
  copilot_createFile: 'Write', create_file: 'Write',
  copilot_fetchWebPage: 'WebFetch', fetch_webpage: 'WebFetch', vscode_fetchWebPage_internal: 'WebFetch',
  runSubagent: 'Agent', search_subagent: 'Agent', manage_todo_list: 'TodoWrite', copilot_manageTodoList: 'TodoWrite',
};
const iso = s => { const t = typeof s === 'number' ? s : Date.parse(s || ''); return Number.isFinite(t) ? t : 0; };

function cliToolInput(name, a = {}) {
  if (typeof a === 'string') { try { a = JSON.parse(a); } catch { a = {}; } }
  return {
    command: a.command, file_path: a.path ?? a.file_path ?? a.filePath, new_string: a.new_str ?? a.new_string,
    content: name === 'create' ? a.file_text ?? a.content : undefined, skill: a.skill ?? a.name, subagent_type: a.agent_type ?? a.subagent_type,
  };
}

// ---------- Copilot CLI ----------
async function collectCli(ctx, split, st) {
  const { paths: P } = ctx;
  const homes = ctx.homes('copilot', [P.env.COPILOT_HOME ? path.resolve(P.env.COPILOT_HOME) : P.join('.copilot'), path.join(P.xdgConfig, '.copilot')]);
  const seen = new Set();
  for (const home of homes) {
    try { st.legacy += fs.readdirSync(path.join(home, 'history-session-state')).length; } catch {}
    const root = path.join(home, 'session-state');
    let dirs = []; try { dirs = fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name); } catch { continue; }
    st.cliHomes++;
    for (const sid of dirs) {
      const dir = path.join(root, sid);
      let files = []; try { files = fs.readdirSync(dir).filter(f => /^events(\.\d+)?\.jsonl$/.test(f)); } catch { continue; }
      if (!files.length) continue;
      // Rotated archives first (events.1.jsonl, events.2.jsonl, …), the live events.jsonl last.
      files.sort((a, b) => (a === 'events.jsonl') - (b === 'events.jsonl') || Number(a.split('.')[1]) - Number(b.split('.')[1]));
      const events = [];
      for (const f of files) for await (const e of readJsonl(path.join(dir, f))) if (e?.type && !e.checkpoint) events.push(e);
      const startEv = events.find(e => e.type === 'session.start');
      const id = startEv?.data?.sessionId || sid;
      if (seen.has(id)) continue;
      seen.add(id);
      if (!events.some(e => e.type === 'user.message')) continue;
      readCliSession(split, st, id, events, startEv);
    }
  }
}

function readCliSession(split, st, id, events, startEv) {
  const cwd = startEv?.data?.context?.cwd || events.find(e => e.data?.context?.cwd)?.data.context.cwd || null;
  const s = split.session({ id, cwd, entry: 'cli' });
  const subs = new Map();
  const sub = agentId => { let x = subs.get(agentId); if (!x) subs.set(agentId, x = split.session({ id: `${id}/${agentId}`, parentId: id, isSub: true, cwd, entry: 'cli' })); return x; };
  let model = startEv?.data?.selectedModel || 'unknown';
  const prevTotals = new Map(); // model → last cumulative usage seen in a shutdown
  let pendingOut = new Map();   // model → outputTokens of replies since the last shutdown (used if no shutdown follows)
  let lastTs = 0, apiCalls = new Set();
  for (const e of events) {
    const ts = iso(e.data?.occurredAt) || iso(e.occurredAt) || iso(e.timestamp) || lastTs;
    if (!ts) continue;
    lastTs = Math.max(lastTs, ts);
    const d = e.data || {};
    const who = e.agentId ? sub(e.agentId) : s;
    switch (e.type) {
      case 'session.model_change': if (d.newModel) model = d.newModel; who.event(ts); break;
      case 'user.message':
        if (e.agentId || d.source || d.agentAuthored || d.isAutopilotContinuation) { who.event(ts); st.cliAuto += e.agentId ? 0 : 1; }
        else s.prompt(ts, typeof d.content === 'string' ? d.content : '');
        break;
      case 'assistant.message': {
        const m = d.model || model;
        const key = d.apiCallId || d.messageId || e.id;
        const hasBody = (typeof d.content === 'string' && d.content.trim()) || d.toolRequests?.length;
        // Chunks of one API call share apiCallId: one reply, one outputTokens value.
        if (!apiCalls.has(key)) {
          apiCalls.add(key);
          if (hasBody) who.reply(ts, m, typeof d.content === 'string' ? d.content : '');
          else who.event(ts);
          if (d.outputTokens) pendingOut.set(m, (pendingOut.get(m) || 0) + d.outputTokens);
        } else who.event(ts);
        break;
      }
      case 'tool.execution_start': {
        const name = d.mcpServerName ? `mcp__${d.mcpServerName}__${d.mcpToolName || d.toolName}` : CLI_TOOLS[d.toolName] || d.toolName;
        who.tool(ts, name, cliToolInput(d.toolName, d.arguments));
        break;
      }
      case 'abort': if (/user|remote/.test(d.reason || '')) s.interrupt(ts); s.event(ts); break;
      case 'session.shutdown': {
        // modelMetrics are session-wide running totals: count what grew since the previous shutdown.
        for (const [m, mm] of Object.entries(d.modelMetrics || {})) {
          const u = mm?.usage || {};
          const cur = { input: u.inputTokens || 0, output: u.outputTokens || 0, cacheRead: u.cacheReadTokens || 0, cacheWrite: u.cacheWriteTokens || 0, reasoning: u.reasoningTokens || 0 };
          const prev = prevTotals.get(m);
          const reset = prev && Object.keys(cur).some(k => cur[k] < prev[k]);
          const delta = {};
          for (const k of Object.keys(cur)) delta[k] = prev && !reset ? cur[k] - prev[k] : cur[k];
          prevTotals.set(m, cur);
          s.usage(ts, m, {
            input: Math.max(0, delta.input - delta.cacheRead - delta.cacheWrite), output: delta.output,
            cacheRead: delta.cacheRead, cacheWrite: delta.cacheWrite, reasoning: delta.reasoning,
          });
        }
        pendingOut = new Map();
        s.event(ts);
        break;
      }
      default: who.event(ts);
    }
  }
  // Crashed / still-open tail without a shutdown: only output tokens are known.
  if (pendingOut.size) { st.cliNoShutdown++; for (const [m, out] of pendingOut) s.usage(lastTs, m, { output: out }); }
  for (const x of subs.values()) x.end();
  s.end();
  st.cli++;
}

// ---------- VS Code chat ----------
// Replays a chatSessions/<id>.jsonl mutation log: kind 0 = initial state, 1 = set, 2 = push (truncate to i first), 3 = delete.
export function replayMutationLog(lines) {
  let state = null;
  const walk = (k, create) => {
    let o = state;
    for (let i = 0; i < k.length - 1; i++) {
      if (o[k[i]] == null) { if (!create) return null; o[k[i]] = typeof k[i + 1] === 'number' ? [] : {}; }
      o = o[k[i]];
    }
    return o;
  };
  for (const e of lines) {
    if (!e || typeof e !== 'object') continue;
    if (e.kind === 0) { state = e.v; continue; }
    if (!state || !Array.isArray(e.k) || !e.k.length) continue;
    const parent = walk(e.k, true), key = e.k[e.k.length - 1];
    if (!parent) continue;
    if (e.kind === 1) parent[key] = e.v;
    else if (e.kind === 2) {
      let arr = parent[key]; if (!Array.isArray(arr)) arr = parent[key] = [];
      if (Number.isInteger(e.i)) arr.length = Math.min(arr.length, e.i);
      if (Array.isArray(e.v)) arr.push(...e.v);
    } else if (e.kind === 3) { if (Array.isArray(parent)) parent.splice(key, 1); else delete parent[key]; }
  }
  return state;
}

const responseText = r => (Array.isArray(r) ? r : [r]).map(p => (typeof p === 'string' ? p : p && !p.kind && typeof p.value === 'string' ? p.value : p?.kind === 'markdownContent' ? p.content?.value || '' : '')).join('');

function vscToolName(p) {
  const id = p.toolId || '';
  if (p.source?.type === 'mcp') {
    const server = String(p.source.serverLabel || p.source.label || 'mcp').replace(/\s+/g, '_').replace(/__/g, '_');
    return `mcp__${server}__${id.replace(/^mcp_[^_]+_/, '')}`;
  }
  return VSC_TOOLS[id] || id;
}

async function collectVscode(ctx, split, st) {
  const { paths: P } = ctx;
  const found = new Map(); // sessionId → { file, cwd, requests, product }
  const consider = async (file, cwd, product) => {
    let doc = null;
    if (file.endsWith('.jsonl')) { const lines = []; for await (const e of readJsonl(file)) lines.push(e); doc = replayMutationLog(lines); }
    else doc = readJson(file);
    if (!doc || !Array.isArray(doc.requests)) { if (doc === null) st.vscBad++; return; }
    const sid = doc.sessionId || path.basename(file).replace(/\.jsonl?$/, '');
    const prev = found.get(sid);
    // The same session can be copied into another workspace; .jsonl beats a stale .json of the same session.
    if (prev && (prev.doc.requests.length > doc.requests.length || (prev.doc.requests.length === doc.requests.length && prev.file.endsWith('.jsonl')))) return;
    found.set(sid, { file, cwd: cwd || uriToPath(doc.workingDirectory) || null, doc, product });
  };
  for (const { product, user } of vscodeUserDirs(P)) {
    const ws = path.join(user, 'workspaceStorage');
    let names = []; try { names = fs.readdirSync(ws); } catch {}
    for (const n of names) {
      const chat = path.join(ws, n, 'chatSessions');
      let files = []; try { files = fs.readdirSync(chat).filter(f => /\.jsonl?$/.test(f)); } catch { continue; }
      const w = readJson(path.join(ws, n, 'workspace.json')) || {};
      const cwd = uriToPath(w.folder) || (w.workspace ? path.dirname(uriToPath(w.workspace) || '') : null);
      for (const f of files.sort()) await consider(path.join(chat, f), cwd, product);
    }
    const empty = path.join(user, 'globalStorage', 'emptyWindowChatSessions');
    let files = []; try { files = fs.readdirSync(empty).filter(f => /\.jsonl?$/.test(f)); } catch {}
    for (const f of files.sort()) await consider(path.join(empty, f), null, product);
  }
  for (const [sid, { cwd, doc }] of found) {
    const s = split.session({ id: sid, cwd, entry: 'vscode' });
    let any = false;
    for (const r of doc.requests) {
      const ts = iso(r.timestamp);
      if (!ts) continue;
      const ext = String(r.agent?.extensionId?.value || r.agent?.extensionId || '').toLowerCase();
      if (ext && !ext.startsWith('github.copilot')) { st.vscOther++; continue; } // another extension's chat participant
      any = true;
      const text = typeof r.message === 'string' ? r.message : r.message?.text;
      const system = r.isSystemInitiated || r.requestSource || r.systemInitiatedLabel || r.hiddenFromTranscript || r.requestHiddenFromTranscript || r.isHidden;
      if (system) s.event(ts); else s.prompt(ts, text || (r.variableData?.variables?.length ? '[attachment]' : ''));
      const model = r.modelId || 'unknown';
      const resp = Array.isArray(r.response) ? r.response : r.response ? [r.response] : [];
      const done = iso(r.modelState?.completedAt) || (r.elapsedMs ? ts + r.elapsedMs : 0) || iso(r.responseTimestamp) || ts;
      for (const p of resp) {
        if (p?.kind !== 'toolInvocationSerialized') continue;
        const at = iso(p.startedAt) || ts;
        s.tool(at, vscToolName(p), { command: p.toolSpecificData?.commandLine?.original ?? p.toolSpecificData?.commandLine?.toolEdited, subagent_type: p.toolSpecificData?.agentName });
        if (p.completedAt) s.event(iso(p.completedAt));
      }
      const body = responseText(resp);
      if (resp.length) s.reply(done, model, body);
      if (r.modelState?.value === 2 || r.isCanceled) s.interrupt(done);
      if (Array.isArray(r.modelTotals) && r.modelTotals.length) {
        for (const t of r.modelTotals) s.usage(done, t.model || model, { input: Math.max(0, (t.inputTokens || 0) - (t.cachedTokens || 0)), cacheRead: t.cachedTokens || 0, output: t.outputTokens || 0 });
      } else if (r.completionTokens || r.promptTokens) {
        s.usage(done, model, { input: r.promptTokens || 0, output: r.completionTokens || 0 });
        st.vscLowerBound++;
      }
    }
    if (any) st.vsc++;
    s.end();
  }
}

export async function collect(ctx) {
  const { year } = ctx;
  const split = new Split(ctx);
  const notes = [];
  const st = { cli: 0, cliHomes: 0, cliAuto: 0, cliNoShutdown: 0, legacy: 0, vsc: 0, vscOther: 0, vscBad: 0, vscLowerBound: 0 };
  await collectCli(ctx, split, st);
  await collectVscode(ctx, split, st);
  const parts = split.result();
  const days = Object.values(parts).flatMap(r => Object.keys(r.A.days || {})).sort();
  if (!st.cliHomes && !st.vsc && !st.vscBad) notes.push('No Copilot CLI session-state and no VS Code chat sessions found.');
  else if (!days.length) notes.push(`No GitHub Copilot activity in ${year}.`);
  if (st.legacy) notes.push(`${st.legacy} Copilot CLI sessions from before v0.0.342 (history-session-state) are not read.`);
  if (st.cliNoShutdown) notes.push(`${st.cliNoShutdown} Copilot CLI sessions ended without a shutdown record: only their output tokens are known.`);
  if (st.vscLowerBound) notes.push('VS Code Copilot Chat keeps only the last model call\'s prompt size per request and no cache data: its input tokens are a lower bound.');
  if (st.vscOther) notes.push(`${st.vscOther} VS Code chat requests to other extensions' participants skipped.`);
  if (st.vscBad) notes.push(`${st.vscBad} VS Code chat session files could not be read.`);
  return { parts, coverage: { firstDay: days[0] || null, partial: false }, notes };
}
