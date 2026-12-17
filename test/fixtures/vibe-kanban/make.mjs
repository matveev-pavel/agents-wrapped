// Recreates the synthetic Vibe Kanban home: node test/fixtures/vibe-kanban/make.mjs (output is committed).
// ~/Library/Application Support/ai.bloop.vibe-kanban/db.v2.sqlite on the v0.1.48 schema (schema-v2.sql: all 76 migrations), and logs:
//   W1 Claude Code workspace, two turns with the same agent_session_id; its worktree path is stored as /var/folders/…
//   W2 Codex workspace: one turn, plus a rolled-back turn (dropped = 1) with a second thread id — it still ran
//   W3 HERMES_AGENT (ACP registry agent, no collector): prompt + summary per turn → collect()
// Plus VK's empty Claude probe files (one `api-request-route` line, ~129 bytes, seen on a live 0.1.48 run): no sessions, no prompts.
// Plus a Claude session with an unknown id logged under /private/var/folders/… inside W1 (alias prefix), and a direct Codex session.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

if (process.env.NODE_TEST_CONTEXT) process.exit(0);

const here = path.dirname(fileURLToPath(import.meta.url));
const HOME = path.join(here, 'home');
fs.rmSync(HOME, { recursive: true, force: true });
const J = JSON.stringify, jl = rows => rows.map(r => J(r)).join('\n') + '\n';
const T0 = Date.UTC(2026, 1, 10, 9, 0, 0), iso = ms => new Date(ms).toISOString();
const rfc = ms => iso(ms).replace('Z', '000+00:00'), plain = ms => iso(ms).replace('T', ' ').replace('Z', ''); // both formats occur
const BASE = '/var/folders/xy/abc123/T/vibe-kanban/worktrees';
const W1 = `${BASE}/a1b2-fix-login`, W2 = `${BASE}/c3d4-speed-up`, W3 = `${BASE}/e5f6-docs`;
const CLAUDE_A = '7c9e6679-7425-40de-944b-e07fc1f90ae7', CLAUDE_P = '7c9e6679-7425-40de-944b-e07fc1f90ae8';
const CODEX_A = '019c0000-0000-7000-8000-000000000001', CODEX_DROPPED = '019c0000-0000-7000-8000-000000000002', CODEX_DIRECT = '019c0000-0000-7000-8000-000000000003';

const dir = path.join(HOME, 'Library', 'Application Support', 'ai.bloop.vibe-kanban');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'config.json'), J({ config_version: 'v8', git_branch_prefix: 'vk', workspace_dir: null }));
const db = new DatabaseSync(path.join(dir, 'db.v2.sqlite'));
db.exec(fs.readFileSync(path.join(here, 'schema-v2.sql'), 'utf8'));
const uuid = n => Buffer.from(String(n).padStart(32, '0'), 'hex');
const run = (sql, ...a) => db.prepare(sql).run(...a);
run(`INSERT INTO repos (id, path, name, display_name) VALUES (?, '/Users/me/shop', 'shop', 'shop')`, uuid(1));
let n = 100;
function workspace(id, ref, executor, at, turns) {
  run(`INSERT INTO workspaces (id, container_ref, branch, created_at) VALUES (?, ?, ?, ?)`, uuid(id), ref, 'vk/' + path.basename(ref), rfc(at));
  run(`INSERT INTO sessions (id, workspace_id, executor, agent_working_dir, created_at) VALUES (?, ?, ?, 'shop', ?)`, uuid(id + 10), uuid(id), executor, plain(at));
  turns.forEach(([sid, prompt, summary, dropped = 0], i) => {
    const ep = uuid(++n), t = at + i * 600e3;
    run(`INSERT INTO execution_processes (id, session_id, executor_action, status, dropped, started_at, completed_at, run_reason) VALUES (?, ?, ?, 'completed', ?, ?, ?, 'codingagent')`,
      ep, uuid(id + 10), J({ typ: { type: i ? 'CodingAgentFollowUpRequest' : 'CodingAgentInitialRequest', prompt, executor_config: { executor } } }), dropped, i % 2 ? plain(t) : rfc(t), rfc(t + 60e3));
    run(`INSERT INTO coding_agent_turns (id, execution_process_id, agent_session_id, prompt, summary) VALUES (?, ?, ?, ?, ?)`, uuid(++n), ep, sid, prompt, summary);
  });
  // a setup script process: not a coding-agent turn
  run(`INSERT INTO execution_processes (id, session_id, status, started_at, run_reason) VALUES (?, ?, 'completed', ?, 'setupscript')`, uuid(++n), uuid(id + 10), rfc(at - 1000));
}
workspace(1, W1, 'CLAUDE_CODE', T0, [[CLAUDE_A, 'Fix the login redirect', 'Fixed.'], [CLAUDE_A, 'Add a test', 'Added.']]);
workspace(2, W2, 'CODEX', T0 + 86400e3, [[CODEX_A, 'Speed up the build', 'Done.'], [CODEX_DROPPED, 'Try another approach', 'Tried.', 1]]);
workspace(3, W3, 'HERMES_AGENT', T0 + 2 * 86400e3, [['hermes-1', 'Write the changelog', 'Changelog written.']]);
db.close();

function claude(id, cwd, at, prompts) {
  const d = path.join(HOME, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-')); fs.mkdirSync(d, { recursive: true });
  const b = { cwd, sessionId: id, version: '3.1.0', entrypoint: 'sdk-cli' };
  fs.writeFileSync(path.join(d, `${id}.jsonl`), jl(prompts.flatMap((p, i) => [
    { type: 'user', ...b, timestamp: iso(at + i * 600e3), uuid: `${id}u${i}`, message: { role: 'user', content: p } },
    { type: 'assistant', ...b, timestamp: iso(at + i * 600e3 + 5000), uuid: `${id}a${i}`, message: { id: `${id}m${i}`, model: 'claude-sonnet-5-5', role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 } } },
  ])));
}
claude(CLAUDE_A, `${W1}/shop`, T0, ['Fix the login redirect', 'Add a test']);
claude(CLAUDE_P, `/private${W1}/shop`, T0 + 3600e3, ['Explain the auth middleware']);
for (const [id, cwd] of [['5d5a8763-0000-4000-8000-000000000001', '/Users/me/shop'], ['0c6ebc0c-0000-4000-8000-000000000002', `/private${W1}/shop`]]) {
  const d = path.join(HOME, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-')); fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, `${id}.jsonl`), J({ type: 'api-request-route', route: 'default', sessionId: id, timestamp: iso(T0 + 1000) }) + '\n');
}
function codex(id, cwd, at, prompt) {
  const d = path.join(HOME, '.codex', 'sessions', '2026', '02', '11'); fs.mkdirSync(d, { recursive: true });
  const rec = (ms, type, payload) => ({ timestamp: iso(ms), type, payload });
  fs.writeFileSync(path.join(d, `rollout-2026-02-11T09-00-00-${id}.jsonl`), jl([
    rec(at, 'session_meta', { id, timestamp: iso(at), cwd, originator: 'codex_app_server', cli_version: '0.132.0', source: 'vscode' }),
    rec(at + 1, 'turn_context', { cwd, model: 'gpt-6.1-sol' }),
    rec(at + 10, 'event_msg', { type: 'user_message', message: prompt }),
    rec(at + 1000, 'event_msg', { type: 'agent_message', message: 'ok' }),
    rec(at + 2000, 'event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50 } } }),
  ]));
}
codex(CODEX_A, `${W2}/shop`, T0 + 86400e3, 'Speed up the build');
codex(CODEX_DROPPED, `${W2}/shop`, T0 + 86400e3 + 600e3, 'Try another approach');
codex(CODEX_DIRECT, '/Users/me/shop', T0 + 5 * 86400e3, 'Direct work');
console.log('vibe-kanban fixture written to', HOME);
