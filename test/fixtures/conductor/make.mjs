// Recreates the synthetic Conductor home: node test/fixtures/conductor/make.mjs (output is committed).
// ~/Library/Application Support/com.conductor.app/conductor.db on the real Conductor 0.94 DDL (schema-0.94.sql), and agent logs:
//   s-claude  new-format Claude chat: id only in session_events rawPayload.session_id; repo r1 sets CLAUDE_CONFIG_DIR=~/.claude_conductor
//   s-codex   Codex chat: rawPayload.thread_id
//   <uuid>    old-format Claude chat: agent session id = sessions.id, workspace under <repo>/.conductor/paris
//   s-muse    Muse chat (no collector): prompts from session_messages → collect()
//   s-hidden  chat deleted by the user (is_hidden) — not in stats
//   s-sub     chat started by s-claude's agent (created_by_session_id, added in 0.105) → child
// Plus a Codex session with an unknown id under ~/conductor/workspaces (prefix) and a direct Claude session in the repo root.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

if (process.env.NODE_TEST_CONTEXT) process.exit(0);

const here = path.dirname(fileURLToPath(import.meta.url));
const HOME = path.join(here, 'home');
fs.rmSync(HOME, { recursive: true, force: true });
const J = JSON.stringify, jl = rows => rows.map(r => J(r)).join('\n') + '\n';
const T0 = Date.UTC(2026, 8, 15, 12, 0, 0), iso = ms => new Date(ms).toISOString(), sq = ms => iso(ms).replace('T', ' ').slice(0, 19);
const CLAUDE_SUB = '5b0e2f1c-7a3d-4c58-9e21-0a1b2c3d4e02', CLAUDE_NEW = '5b0e2f1c-7a3d-4c58-9e21-0a1b2c3d4e01', CLAUDE_OLD = '0c3131e7-4d60-4684-a019-30bba52b5bac', CLAUDE_DIRECT = '0c3131e7-4d60-4684-a019-30bba52b5bad';
const CODEX_A = '019a1b2c-3d4e-7f60-8a9b-0c1d2e3f4a5b', CODEX_P = '019a1b2c-3d4e-7f60-8a9b-0c1d2e3f4a5c';
const TOKYO = '/Users/me/conductor/workspaces/app/tokyo', PARIS = '/Users/me/legacy/.conductor/paris';

const dir = path.join(HOME, 'Library', 'Application Support', 'com.conductor.app');
fs.mkdirSync(dir, { recursive: true });
const db = new DatabaseSync(path.join(dir, 'conductor.db'));
db.exec(fs.readFileSync(path.join(here, 'schema-0.94.sql'), 'utf8'));
const run = (sql, ...a) => db.prepare(sql).run(...a);
db.exec('ALTER TABLE sessions ADD COLUMN created_by_session_id TEXT'); // Conductor 0.105 column (live schema from the Air)
run('INSERT INTO local_workspace_revision_counter (id, latest_revision) VALUES (1, 0)');
run(`INSERT INTO settings (key, value) VALUES ('conductor_root_path', '/Users/me/conductor')`);
run(`INSERT INTO repos (id, name, root_path, storage_version, conductor_config) VALUES ('r1', 'app', '/Users/me/app', 3, ?)`, J({ environment_variables: { local: { CLAUDE_CONFIG_DIR: '~/.claude_conductor' } } }));
run(`INSERT INTO repos (id, name, root_path, storage_version) VALUES ('r2', 'legacy', '/Users/me/legacy', 2)`);
run(`INSERT INTO workspaces (local_id, id, repository_id, directory_name, workspace_path, branch, state, created_at) VALUES ('ws1', 'cloud-ws1', 'r1', 'tokyo', ?, 'me/tokyo', 'ready', ?)`, TOKYO, sq(T0));
run(`INSERT INTO workspaces (local_id, repository_id, directory_name, workspace_path, branch, state, created_at) VALUES ('ws2', 'r2', 'paris', ?, 'me/paris', 'archived', ?)`, PARIS, sq(T0 - 86400e3 * 200));
run(`INSERT INTO workspaces (local_id, repository_id, directory_name, workspace_path, branch, state, created_at) VALUES ('ws3', 'r1', '.', '/Users/me/app', 'main', 'ready', ?)`, sq(T0));
const session = (id, ws, agent, csid, at, hidden = 0) => run(`INSERT INTO sessions (id, workspace_id, agent_type, claude_session_id, title, model, is_hidden, created_at, last_message_at) VALUES (?, ?, ?, ?, 'chat', ?, ?, ?, ?)`,
  id, ws, agent, csid, agent === 'codex' ? 'gpt-6.2-sol' : agent === 'muse' ? 'muse-1' : 'opus', hidden, sq(at), sq(at + 60e3));
session('s-claude', 'ws1', 'claude', null, T0);
session('s-codex', 'cloud-ws1', 'codex', null, T0 + 3600e3);
session(CLAUDE_OLD, 'ws2', null, null, T0 - 86400e3 * 200);
session('s-muse', 'ws3', 'muse', null, T0 + 7200e3);
session('s-hidden', 'ws1', 'claude', null, T0 + 9000e3, 1);
session('s-sub', 'ws1', 'claude', null, T0 + 5000);
run(`UPDATE sessions SET created_by_session_id = 's-claude' WHERE id = 's-sub'`);
let i = 0;
const event = (sid, type, content, at) => run('INSERT INTO session_events (session_id, session_index, event_id, event_type, content, received_at) VALUES (?, ?, ?, ?, ?, ?)', sid, ++i, `e${i}`, type, J(content), iso(at));
event('s-claude', 'userMessage', { id: 'u1', message: 'Add dark mode', state: 'sent', turnId: 't1' }, T0 + 1000);
event('s-claude', 'agent', { rawPayload: { type: 'system', subtype: 'init', session_id: CLAUDE_NEW } }, T0 + 2000);
event('s-sub', 'userMessage', { id: 'u9', message: 'Check the contrast ratios', state: 'sent' }, T0 + 5100);
event('s-sub', 'agent', { rawPayload: { type: 'system', subtype: 'init', session_id: CLAUDE_SUB } }, T0 + 5200);
event('s-codex', 'userMessage', { id: 'u2', message: 'Speed up the build', state: 'sent', turnId: 't2' }, T0 + 3601e3);
event('s-codex', 'agent', { rawPayload: { event: { type: 'thread.started', thread_id: CODEX_A }, thread_id: CODEX_A } }, T0 + 3602e3);
event('s-codex', 'userMessage', { id: 'u3', message: 'queued and never sent', state: 'queued' }, T0 + 3700e3);
run(`INSERT INTO session_messages (id, session_id, role, content, created_at, sent_at) VALUES ('m1', ?, 'user', 'Port the parser', ?, ?)`, CLAUDE_OLD, sq(T0 - 86400e3 * 200), sq(T0 - 86400e3 * 200));
run(`INSERT INTO session_messages (id, session_id, role, content, created_at, sent_at) VALUES ('m2', 's-muse', 'user', 'Sketch the landing page', ?, ?)`, sq(T0 + 7200e3), sq(T0 + 7200e3));
run(`INSERT INTO session_messages (id, session_id, role, content, created_at, sent_at, model) VALUES ('m3', 's-muse', 'assistant', '{"type":"assistant"}', ?, ?, 'muse-1')`, sq(T0 + 7230e3), sq(T0 + 7230e3));
run(`INSERT INTO session_messages (id, session_id, role, content, created_at, sent_at) VALUES ('m4', 's-muse', 'user', 'queued, never sent', ?, NULL)`, sq(T0 + 7300e3));
db.close();

// ---------- agent logs ----------
function claude(home, id, cwd, at, prompt, entrypoint = 'sdk-ts') {
  const d = path.join(HOME, home, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-')); fs.mkdirSync(d, { recursive: true });
  const b = { cwd, sessionId: id, version: '3.1.0', entrypoint };
  fs.writeFileSync(path.join(d, `${id}.jsonl`), jl([
    { type: 'user', ...b, timestamp: iso(at), uuid: id + 'u', message: { role: 'user', content: prompt } },
    { type: 'assistant', ...b, timestamp: iso(at + 5000), uuid: id + 'a', message: { id: id + 'm', model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 } } },
  ]));
}
claude('.claude_conductor', CLAUDE_NEW, TOKYO, T0 + 1000, 'Add dark mode');
claude('.claude_conductor', CLAUDE_SUB, TOKYO, T0 + 5100, 'Check the contrast ratios');
claude('.claude', CLAUDE_OLD, PARIS, T0 - 86400e3 * 200, 'Port the parser');
claude('.claude', CLAUDE_DIRECT, '/Users/me/app', T0 + 10000e3, 'Direct question in the repo root', 'cli');
function codex(id, cwd, at, prompt) {
  const d = path.join(HOME, '.codex', 'sessions', '2026', '09', '15'); fs.mkdirSync(d, { recursive: true });
  const rec = (ms, type, payload) => ({ timestamp: iso(ms), type, payload });
  fs.writeFileSync(path.join(d, `rollout-2026-09-15T12-00-00-${id}.jsonl`), jl([
    rec(at, 'session_meta', { id, timestamp: iso(at), cwd, originator: 'codex_sdk_ts', cli_version: '0.200.0', source: 'exec' }),
    rec(at + 1, 'turn_context', { cwd, model: 'gpt-6.2-sol' }),
    rec(at + 10, 'event_msg', { type: 'user_message', message: prompt }),
    rec(at + 1000, 'event_msg', { type: 'agent_message', message: 'ok' }),
    rec(at + 2000, 'event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50 } } }),
  ]));
}
codex(CODEX_A, TOKYO, T0 + 3601e3, 'Speed up the build');
codex(CODEX_P, '/Users/me/conductor/workspaces/app/kyoto', T0 + 5000e3, 'Fix lint in kyoto');
console.log('conductor fixture written to', HOME);
