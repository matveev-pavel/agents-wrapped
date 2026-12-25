// Recreates the synthetic bb home: node test/fixtures/bb/make.mjs (output is committed).
// ~/.bb/bb.db (real DDL from bb 0.52.0, ddl.sql) + the agent logs bb's providers wrote:
//   thr_claude  Claude Code main thread: a human prompt; the log also holds bb service messages (not prompts)
//   thr_codex   Codex main thread; its delegation item names a native Codex subagent (CODEX_SUB) → child
//   thr_review  Codex thread spawned by thr_claude (parent_thread_id) → child: tokens count, prompts/sessions don't
//   thr_wf      Claude Code thread created by the workflows plugin → child
//   thr_free    acp-freehand (no agent collector): read from bb.db by bb's collect()
//   thr_glm     glm (OpenCode) whose OpenCode session is not on disk: collect() adds it as agent opencode
//   thr_glm2    glm whose OpenCode session is on disk (JSON store): counted by the opencode collector, not again
//   plus one direct Claude Code and one direct Codex session.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

if (process.env.NODE_TEST_CONTEXT) process.exit(0);

const here = path.dirname(fileURLToPath(import.meta.url));
const HOME = path.join(here, 'home');
fs.rmSync(HOME, { recursive: true, force: true });
const J = JSON.stringify;
const jl = rows => rows.map(r => J(r)).join('\n') + '\n';
const T0 = Date.UTC(2026, 9, 20, 9, 0, 0); // 2026-10-20 09:00Z
const iso = ms => new Date(ms).toISOString();

const CLAUDE_MAIN = '11111111-2222-4333-8444-555555555551';
const CLAUDE_WF = '11111111-2222-4333-8444-555555555552';
const CLAUDE_DIRECT = '11111111-2222-4333-8444-555555555553';
const CODEX_MAIN = '01a00000-0000-7000-8000-000000000001';
const CODEX_SUB = '01a00000-0000-7000-8000-000000000002';
const CODEX_CHILD = '01a00000-0000-7000-8000-000000000003';
const CODEX_DIRECT = '01a00000-0000-7000-8000-000000000004';
const FREE = 'free-session-0001';

// ---------- bb.db ----------
const dir = path.join(HOME, '.bb');
fs.mkdirSync(path.join(dir, 'thread-storage'), { recursive: true });
const db = new DatabaseSync(path.join(dir, 'bb.db'));
db.exec('PRAGMA foreign_keys = OFF');
db.exec(fs.readFileSync(path.join(here, 'ddl.sql'), 'utf8'));
const ins = (t, row) => { const k = Object.keys(row); db.prepare(`INSERT INTO ${t} (${k.map(c => `\`${c}\``).join(',')}) VALUES (${k.map(() => '?').join(',')})`).run(...Object.values(row)); };
ins('projects', { id: 'proj_demo', name: 'demo-app', created_at: T0, updated_at: T0, kind: 'standard' });
const base = { project_id: 'proj_demo', created_by_user_id: 'usr_local', status: 'idle', status_changed_at: T0, latest_attention_at: T0, updated_at: T0 };
const thread = (id, provider, o = {}) => ins('threads', { ...base, id, provider_id: provider, title: id, created_at: T0, ...o });
thread('thr_claude', 'claude-code');
thread('thr_codex', 'codex');
thread('thr_review', 'codex', { parent_thread_id: 'thr_claude' });
thread('thr_wf', 'claude-code', { origin_plugin_id: 'workflows' });
thread('thr_free', 'acp-freehand');
thread('thr_glm', 'glm');
thread('thr_glm2', 'glm');
thread('thr_old', 'codex', { created_at: Date.UTC(2025, 5, 1) }); // last year: not in stats
let n = 0; const seq = {};
const ev = (th, type, data, o = {}) => ins('events', {
  id: `evt_${++n}`, thread_id: th, scope_kind: o.turn ? 'turn' : 'thread', turn_id: o.turn ?? null, provider_thread_id: o.pt ?? null,
  sequence: (seq[th] = (seq[th] ?? 0) + 1), type, item_id: o.item ?? null, item_kind: o.kind ?? null, data: J(data), created_at: o.at,
});
const request = (th, at, text, extra = {}) => ev(th, 'client/turn/requested', { source: 'spawn', initiator: 'user', requestId: `r${n}`, senderThreadId: null, input: [{ type: 'text', text }], ...extra }, { at });
for (const [th, pt] of [['thr_claude', CLAUDE_MAIN], ['thr_codex', CODEX_MAIN], ['thr_review', CODEX_CHILD], ['thr_wf', CLAUDE_WF], ['thr_free', FREE], ['thr_glm', 'ses_glm_missing'], ['thr_glm2', 'ses_glm_found']]) ev(th, 'thread/identity', { providerThreadId: pt }, { pt, at: T0 });
ev('thr_old', 'thread/identity', { providerThreadId: 'old-session' }, { pt: 'old-session', at: Date.UTC(2025, 5, 1) });
request('thr_old', Date.UTC(2025, 5, 1, 1), 'old prompt');
request('thr_claude', T0 + 1000, 'Add a settings page');
request('thr_claude', T0 + 600e3, '[bb system]\n\n@thread:thr_review completed: looks good', { initiator: 'system', source: 'tell' });
request('thr_codex', T0 + 2000, 'Fix the flaky test');
ev('thr_codex', 'item/completed', { item: { type: 'delegation', id: 'd1', childRef: CODEX_SUB, label: '/root/research' } }, { turn: 't1', pt: CODEX_MAIN, item: 'd1', kind: 'delegation', at: T0 + 60e3 });
ev('thr_claude', 'item/completed', { item: { type: 'delegation', id: 'd2', childRef: 'toolu_01ABC', label: 'Explore' } }, { turn: 't2', pt: CLAUDE_MAIN, item: 'd2', kind: 'delegation', at: T0 + 70e3 });
request('thr_review', T0 + 3000, 'Review the settings page', { senderThreadId: null });
request('thr_wf', T0 + 4000, '[BB workflow docs · run wfr_1 · step 1]\n\nTranslate chapter 1');
request('thr_codex', T0 + 900e3, '[bb message from thread:thr_claude]\n\nPlease rebase', { initiator: 'agent', source: 'tell', senderThreadId: 'thr_claude' });
// freehand: one human prompt, one inter-thread message, a reply and a command
request('thr_free', T0 + 5000, 'Summarize the open issues', { execution: { model: 'gpt-6.3-astra' } });
ev('thr_free', 'turn/started', {}, { turn: 'tf1', pt: FREE, at: T0 + 5001 });
ev('thr_free', 'item/started', { item: { type: 'commandExecution', id: 'c1', command: 'gh issue list' } }, { turn: 'tf1', pt: FREE, item: 'c1', kind: 'commandExecution', at: T0 + 6000 });
ev('thr_free', 'item/completed', { item: { type: 'commandExecution', id: 'c1', command: 'gh issue list' } }, { turn: 'tf1', pt: FREE, item: 'c1', kind: 'commandExecution', at: T0 + 7000 });
ev('thr_free', 'item/completed', { item: { type: 'agentMessage', id: 'm1', text: 'Three issues are open.' } }, { turn: 'tf1', pt: FREE, item: 'm1', kind: 'agentMessage', at: T0 + 8000 });
ev('thr_free', 'turn/completed', { status: 'completed' }, { turn: 'tf1', pt: FREE, at: T0 + 8100 });
request('thr_free', T0 + 20000, '[bb message from thread:thr_codex]\n\nDone', { initiator: 'agent', source: 'tell', senderThreadId: 'thr_codex' });
// glm: one prompt, one reply, cumulative usage
request('thr_glm2', T0 + 50000, 'Write a changelog');
request('thr_glm', T0 + 30000, 'Rename the config keys', { execution: { model: 'glm-5.4' } });
ev('thr_glm', 'turn/started', {}, { turn: 'tg1', pt: 'ses_glm_missing', at: T0 + 30001 });
ev('thr_glm', 'item/completed', { item: { type: 'agentMessage', id: 'g1', text: 'Renamed.' } }, { turn: 'tg1', pt: 'ses_glm_missing', item: 'g1', kind: 'agentMessage', at: T0 + 40000 });
ev('thr_glm', 'thread/tokenUsage/updated', { tokenUsage: { total: { totalTokens: 1300, inputTokens: 200, cachedInputTokens: 1000, cacheReadInputTokens: 1000, outputTokens: 100 } } }, { pt: 'ses_glm_missing', at: T0 + 40100 });
ev('thr_glm', 'turn/completed', { status: 'completed' }, { turn: 'tg1', pt: 'ses_glm_missing', at: T0 + 40200 });
db.close();

// ---------- Claude Code logs (~/.claude/projects/<cwd>/<session>.jsonl) ----------
function claude(id, cwd, rows, entrypoint = 'sdk-ts') {
  const d = path.join(HOME, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(d, { recursive: true });
  const b = { cwd, sessionId: id, version: '3.1.0', entrypoint };
  fs.writeFileSync(path.join(d, `${id}.jsonl`), jl(rows.map(([ts, role, x], i) => role === 'user'
    ? { type: 'user', ...b, timestamp: iso(ts), uuid: `${id}-u${i}`, message: { role: 'user', content: x } }
    : { type: 'assistant', ...b, timestamp: iso(ts), uuid: `${id}-a${i}`, message: { id: `${id}-m${i}`, model: 'claude-sonnet-5-5', role: 'assistant', content: [{ type: 'text', text: x }], usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 100, cache_creation_input_tokens: 5 } } })));
}
const WT = '/Users/me/.bb/plugins/environment-git-worktree/host-data/worktrees/thr_claude-1/demo-app';
claude(CLAUDE_MAIN, WT, [
  [T0 + 1000, 'user', 'Add a settings page'],
  [T0 + 5000, 'assistant', 'Added it.'],
  [T0 + 300e3, 'user', 'Your earlier AskUserQuestion tool call has finished. Its result: {"answer":"yes"}'],
  [T0 + 305e3, 'assistant', 'Continuing.'],
  [T0 + 600e3, 'user', '[bb system]\n\n@thread:thr_review completed: looks good'],
  [T0 + 605e3, 'assistant', 'Merged.'],
]);
claude(CLAUDE_WF, WT, [[T0 + 4000, 'user', '[BB workflow docs · run wfr_1 · step 1]\n\nTranslate chapter 1'], [T0 + 9000, 'assistant', 'Translated.']]);
claude(CLAUDE_DIRECT, '/Users/me/side-project', [[T0 + 3600e3, 'user', 'Write a README'], [T0 + 3605e3, 'assistant', 'Written.']], 'cli');

// ---------- Codex rollouts (~/.codex/sessions/YYYY/MM/DD/rollout-…-<id>.jsonl) ----------
function codex(id, cwd, at, prompts, extraMeta = {}) {
  const d = path.join(HOME, '.codex', 'sessions', '2026', '10', '20');
  fs.mkdirSync(d, { recursive: true });
  const rec = (ms, type, payload) => ({ timestamp: iso(ms), type, payload });
  const rows = [rec(at, 'session_meta', { id, timestamp: iso(at), cwd, originator: 'codex_app_server', cli_version: '0.200.0', source: 'vscode', ...extraMeta }), rec(at + 1, 'turn_context', { cwd, model: 'gpt-6.2-sol' })];
  let t = at + 10;
  for (const p of prompts) {
    rows.push(rec(t, 'event_msg', { type: 'user_message', message: p }));
    rows.push(rec(t + 1000, 'event_msg', { type: 'agent_message', message: 'ok' }));
    rows.push(rec(t + 1001, 'response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }));
    t += 60e3;
  }
  rows.push(rec(t, 'event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50, reasoning_output_tokens: 10 } } }));
  fs.writeFileSync(path.join(d, `rollout-2026-10-20T09-00-00-${id}.jsonl`), jl(rows));
}
codex(CODEX_MAIN, '/Users/me/demo-app', T0 + 2000, ['Fix the flaky test', 'Your earlier AskUserQuestion tool call has finished. Its result: ok']);
codex(CODEX_SUB, '/Users/me/demo-app', T0 + 60e3, ['Research the flake']);
codex(CODEX_CHILD, '/Users/me/demo-app', T0 + 3000, ['Review the settings page']);
codex(CODEX_DIRECT, '/Users/me/other', T0 + 7200e3, ['Bump the version']);
// ---------- OpenCode JSON store (~/.local/share/opencode/storage) for thr_glm2 ----------
const oc = path.join(HOME, '.local', 'share', 'opencode', 'storage');
const w = (rel, obj) => { fs.mkdirSync(path.dirname(path.join(oc, rel)), { recursive: true }); fs.writeFileSync(path.join(oc, rel), J(obj)); };
w('session/prj_1/ses_glm_found.json', { id: 'ses_glm_found', version: '0.3.0', projectID: 'prj_1', directory: '/Users/me/demo-app', title: 'Changelog', time: { created: T0 + 50000, updated: T0 + 60000 } });
w('message/ses_glm_found/msg_1.json', { id: 'msg_1', sessionID: 'ses_glm_found', role: 'user', time: { created: T0 + 50000 } });
w('part/msg_1/prt_1.json', { id: 'prt_1', messageID: 'msg_1', sessionID: 'ses_glm_found', type: 'text', text: 'Write a changelog' });
w('message/ses_glm_found/msg_2.json', { id: 'msg_2', sessionID: 'ses_glm_found', role: 'assistant', modelID: 'glm-5.4', providerID: 'zai-coding-plan', cost: 0, tokens: { input: 5, output: 5, reasoning: 0, cache: { read: 5, write: 0 } }, time: { created: T0 + 51000, completed: T0 + 55000 } });
console.log('bb fixture written to', HOME);
