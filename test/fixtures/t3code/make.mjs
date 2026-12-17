// Recreates the synthetic T3 Code home: node test/fixtures/t3code/make.mjs (output is committed).
// ~/.t3/userdata/statev2.sqlite (V2 tables used by the launcher, columns as in T3 main @180b54c5) + settings.json, and agent logs:
//   T1 Codex thread in a T3 worktree (id match)          T2 Claude thread on instance claude_work (homePath ~/.claude_work)
//   T3 Claude subagent thread of T2 → child              T4 import:codex:… (terminal session imported, no T3 run) → direct
//   T5 V1 thread: Codex id only in provider_session_runtime     T6 driver "muse" (no collector): T3's own messages → collect()
//   + a Codex rollout with an unknown id whose cwd is inside T1's worktree (prefix match), and a direct Codex session.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

if (process.env.NODE_TEST_CONTEXT) process.exit(0);

const HOME = path.join(path.dirname(fileURLToPath(import.meta.url)), 'home');
fs.rmSync(HOME, { recursive: true, force: true });
const J = JSON.stringify, jl = rows => rows.map(r => J(r)).join('\n') + '\n';
const T0 = Date.UTC(2026, 10, 12, 10, 0, 0), iso = ms => new Date(ms).toISOString();
const WT = '/Users/me/.t3/worktrees/acme/t3-3f9a1c2e-1a2b3c4d5e6f7a8b';
const CODEX_A = '019a7f3c-0000-7000-8000-00000000000a', CODEX_PREFIX = '019a7f3c-0000-7000-8000-00000000000b';
const CODEX_IMP = '019a7f3c-0000-7000-8000-00000000000c', CODEX_V1 = '019a7f3c-0000-7000-8000-00000000000d';
const CODEX_DIRECT = '019a7f3c-0000-7000-8000-00000000000e';
const CLAUDE_A = '5b3f7e92-0000-4000-8000-000000000001', CLAUDE_SUB = '5b3f7e92-0000-4000-8000-000000000002';

const state = path.join(HOME, '.t3', 'userdata');
fs.mkdirSync(state, { recursive: true });
fs.writeFileSync(path.join(state, 'settings.json'), J({
  worktreesDirectory: '', previousWorktreesDirectories: ['/Users/me/old-t3-worktrees'],
  providerInstances: { codex: { driver: 'codex' }, claude_work: { driver: 'claudeAgent', config: { homePath: '~/.claude_work' } } },
}, null, 2));
const db = new DatabaseSync(path.join(state, 'statev2.sqlite'));
db.exec(`
CREATE TABLE effect_sql_migrations (migration_id integer PRIMARY KEY NOT NULL, created_at datetime NOT NULL DEFAULT current_timestamp, name VARCHAR(255) NOT NULL);
CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_root TEXT NOT NULL, scripts_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT);
CREATE TABLE projection_thread_sessions (thread_id TEXT PRIMARY KEY, status TEXT NOT NULL, provider_name TEXT, provider_session_id TEXT, provider_thread_id TEXT, active_turn_id TEXT, last_error TEXT, updated_at TEXT NOT NULL, runtime_mode TEXT NOT NULL DEFAULT 'full-access', provider_instance_id TEXT);
CREATE TABLE provider_session_runtime (thread_id TEXT PRIMARY KEY, provider_name TEXT NOT NULL, adapter_key TEXT NOT NULL, runtime_mode TEXT NOT NULL DEFAULT 'full-access', status TEXT NOT NULL, last_seen_at TEXT NOT NULL, resume_cursor_json TEXT, runtime_payload_json TEXT, provider_instance_id TEXT);
CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, default_provider TEXT NOT NULL, runtime_mode TEXT NOT NULL, interaction_mode TEXT NOT NULL, active_provider_thread_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT, deleted_at TEXT, payload_json TEXT NOT NULL, provider_instance_id TEXT, fork_run_ids_json TEXT);
CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, owner_node_id TEXT, provider TEXT NOT NULL, provider_session_id TEXT, status TEXT NOT NULL, first_run_ordinal INTEGER, last_run_ordinal INTEGER, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL, driver TEXT, provider_instance_id TEXT);
CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL, provider TEXT NOT NULL, provider_thread_id TEXT, status TEXT NOT NULL, requested_at TEXT NOT NULL, completed_at TEXT, payload_json TEXT NOT NULL, provider_instance_id TEXT);
CREATE TABLE orchestration_v2_projection_provider_turns (provider_turn_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, provider_thread_id TEXT NOT NULL, node_id TEXT NOT NULL, run_attempt_id TEXT, ordinal INTEGER NOT NULL, status TEXT NOT NULL, started_at TEXT, completed_at TEXT, payload_json TEXT NOT NULL);
CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT, node_id TEXT, role TEXT NOT NULL, streaming INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL, search_text TEXT);
CREATE TABLE orchestration_v2_projection_subagents (subagent_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT, parent_node_id TEXT NOT NULL, provider TEXT NOT NULL, provider_thread_id TEXT, child_thread_id TEXT, origin TEXT NOT NULL, status TEXT NOT NULL, started_at TEXT, completed_at TEXT, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL, driver TEXT, provider_instance_id TEXT, completion_delivery_state TEXT);
`);
db.prepare('INSERT INTO effect_sql_migrations (migration_id, name) VALUES (161, ?)').run('TimelineHistoryReadIndexes');
const ins = (t, row) => { const k = Object.keys(row); db.prepare(`INSERT INTO ${t} (${k.join(',')}) VALUES (${k.map(() => '?').join(',')})`).run(...Object.values(row)); };
ins('projection_projects', { project_id: 'p1', title: 'acme', workspace_root: '/Users/me/acme', scripts_json: '[]', created_at: iso(T0), updated_at: iso(T0) });
let runNo = 0;
function thread({ id, instance, driver, native, at, wt = null, rel = null, parent = null, runs = 1, msgs = null }) {
  const pt = `provider-thread:provider:${driver}:native-thread:${native}`;
  ins('orchestration_v2_projection_threads', { thread_id: id, project_id: 'p1', title: id, default_provider: instance, runtime_mode: 'full-access', interaction_mode: 'default',
    active_provider_thread_id: pt, created_at: iso(at), updated_at: iso(at + 60e3), payload_json: J({ id, worktreePath: wt, branch: wt ? 't3/3f9a1c2e' : null,
      historyOrigin: id.startsWith('import:') ? 'v1_import' : 'native', lineage: { parentThreadId: parent, relationshipToParent: rel, rootThreadId: parent || id } }), provider_instance_id: instance });
  if (native) ins('orchestration_v2_projection_provider_threads', { provider_thread_id: pt, thread_id: id, provider: instance, status: 'idle', updated_at: iso(at),
    payload_json: J({ id: pt, driver, providerInstanceId: instance, appThreadId: id, nativeThreadRef: { driver, nativeId: native, strength: 'strong' } }), driver, provider_instance_id: instance });
  for (let i = 0; i < runs; i++) {
    const r = `run-${++runNo}`;
    ins('orchestration_v2_projection_runs', { run_id: r, thread_id: id, ordinal: i + 1, provider: instance, provider_thread_id: pt, status: 'completed', requested_at: iso(at + i * 1000), completed_at: iso(at + i * 1000 + 30e3), payload_json: '{}', provider_instance_id: instance });
    ins('orchestration_v2_projection_provider_turns', { provider_turn_id: `turn-${runNo}`, thread_id: id, provider_thread_id: pt, node_id: `n${runNo}`, ordinal: i + 1, status: 'completed',
      started_at: iso(at + i * 1000), completed_at: iso(at + i * 1000 + 30e3),
      payload_json: J({ model: 'muse-2', turnTokenUsage: { usageScope: 'main_agent', usageStatus: 'complete', inputTokens: 1000, cachedInputTokens: 400, outputTokens: 100, reasoningTokens: 0, models: ['muse-2'] } }) });
  }
  for (const [role, text, dt] of msgs || [['user', 'Please look at ' + id, 0], ['assistant', 'Done.', 20e3]])
    ins('orchestration_v2_projection_messages', { message_id: `m-${id}-${role}-${dt}`, thread_id: id, role, streaming: 0, created_at: iso(at + dt), updated_at: iso(at + dt), payload_json: J({ role, text }), search_text: text });
}
thread({ id: 'T1', instance: 'codex', driver: 'codex', native: CODEX_A, at: T0, wt: WT });
thread({ id: 'T2', instance: 'claude_work', driver: 'claudeAgent', native: CLAUDE_A, at: T0 + 3600e3 });
thread({ id: 'T3', instance: 'claude_work', driver: 'claudeAgent', native: CLAUDE_SUB, at: T0 + 3700e3, rel: 'subagent', parent: 'T2' });
ins('orchestration_v2_projection_subagents', { subagent_id: 'n-sub', thread_id: 'T2', parent_node_id: 'n2', provider: 'claude_work', child_thread_id: 'T3', origin: 'provider_native', status: 'completed', updated_at: iso(T0), payload_json: '{}', driver: 'claudeAgent', provider_instance_id: 'claude_work' });
thread({ id: `import:codex:${CODEX_IMP}`, instance: 'codex', driver: 'codex', native: CODEX_IMP, at: T0 + 7200e3, runs: 0 });
thread({ id: 'T5', instance: 'codex', driver: 'codex', native: null, at: T0 - 86400e3 * 30 });
ins('provider_session_runtime', { thread_id: 'T5', provider_name: 'codex', adapter_key: 'codex', status: 'stopped', last_seen_at: iso(T0), resume_cursor_json: J({ threadId: CODEX_V1 }), provider_instance_id: 'codex' });
thread({ id: 'T6', instance: 'muse', driver: 'muse', native: 'muse-session-1', at: T0 + 9000e3, runs: 2,
  msgs: [['user', 'Draft the release notes', 0], ['assistant', 'Draft ready.', 20e3], ['user', 'Shorter please', 60e3], ['assistant', 'Shortened.', 80e3]] });
// empty draft thread seen on a live 0.1.16 install: no provider thread, no run — not counted
ins('orchestration_v2_projection_threads', { thread_id: 'thread:project:p1:bc7cbd58', project_id: 'p1', title: 'New thread', default_provider: 'codex', runtime_mode: 'full-access', interaction_mode: 'default', created_at: iso(T0 + 9500e3), updated_at: iso(T0 + 9500e3), payload_json: '{}', provider_instance_id: 'codex' });
db.close();

// ---------- agent logs ----------
function codex(id, cwd, at, prompt) {
  const d = path.join(HOME, '.codex', 'sessions', '2026', '11', '12'); fs.mkdirSync(d, { recursive: true });
  const rec = (ms, type, payload) => ({ timestamp: iso(ms), type, payload });
  fs.writeFileSync(path.join(d, `rollout-2026-11-12T10-00-00-${id}.jsonl`), jl([
    rec(at, 'session_meta', { id, timestamp: iso(at), cwd, originator: 'codex_app_server', cli_version: '0.200.0', source: 'vscode' }),
    rec(at + 1, 'turn_context', { cwd, model: 'gpt-6.2-sol' }),
    rec(at + 10, 'event_msg', { type: 'user_message', message: prompt }),
    rec(at + 1000, 'event_msg', { type: 'agent_message', message: 'ok' }),
    rec(at + 2000, 'event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50 } } }),
  ]));
}
codex(CODEX_A, WT, T0 + 10, 'Fix the cart total');
codex(CODEX_PREFIX, WT + '/packages/web', T0 + 1800e3, 'Run the web tests'); // id unknown to T3, cwd inside its worktree
codex(CODEX_IMP, '/Users/me/acme', T0 + 7000e3, 'Started in the terminal');
codex(CODEX_V1, '/Users/me/acme', T0 - 86400e3 * 30, 'Old V1 thread');
codex(CODEX_DIRECT, '/Users/me/elsewhere', T0 + 8000e3, 'Unrelated direct work');
function claude(home, id, cwd, at, prompt) {
  const d = path.join(HOME, home, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-')); fs.mkdirSync(d, { recursive: true });
  const b = { cwd, sessionId: id, version: '3.1.0', entrypoint: 'sdk-ts' };
  fs.writeFileSync(path.join(d, `${id}.jsonl`), jl([
    { type: 'user', ...b, timestamp: iso(at), uuid: id + 'u', message: { role: 'user', content: prompt } },
    { type: 'assistant', ...b, timestamp: iso(at + 5000), uuid: id + 'a', message: { id: id + 'm', model: 'claude-sonnet-5-5', role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 } } },
  ]));
}
claude('.claude_work', CLAUDE_A, '/Users/me/acme', T0 + 3600e3, 'Audit the invoices module');
claude('.claude_work', CLAUDE_SUB, '/Users/me/acme', T0 + 3700e3, 'Subagent task: list invoice files');
console.log('t3code fixture written to', HOME);
