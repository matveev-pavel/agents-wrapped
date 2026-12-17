// Recreates the synthetic Cline home: node test/fixtures/cline/make.mjs
//  - classic tasks in ~/.cline/data (JetBrains / standalone / CLI 1.x-2.x) and in VS Code's globalStorage
//  - SDK sessions (Cline 4.x "next" bundle, CLI 3.x): ~/.cline/data/db/sessions.db + sessions/<id>/*.messages.json
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

// `node --test` also picks up this file; rewriting the fixture while the test reads it would race.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);

const home = path.join(path.dirname(fileURLToPath(import.meta.url)), 'home');
fs.rmSync(home, { recursive: true, force: true });
const w = (p, v) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v, null, 1)); };
const data = path.join(home, '.cline', 'data');
const vsc = path.join(home, 'Library', 'Application Support', 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev');
const api = (ts, tokensIn, tokensOut, cacheReads, cacheWrites, cost, extra = {}) =>
  ({ ts, type: 'say', say: 'api_req_started', text: JSON.stringify({ request: '<task>…</task>', tokensIn, tokensOut, cacheWrites, cacheReads, cost, ...extra }), conversationHistoryIndex: 0 });

function task(root, id, ui, models, apiHistory = []) {
  const d = path.join(root, 'tasks', String(id));
  w(path.join(d, 'ui_messages.json'), ui);
  w(path.join(d, 'api_conversation_history.json'), apiHistory);
  w(path.join(d, 'task_metadata.json'), { files_in_context: [], model_usage: models });
}

// ---- classic task A (~/.cline/data): 2 prompts, 3 model calls (one cancelled), subagent tokens, Edit + Bash ----
const A = Date.UTC(2026, 0, 2, 10); // 2026-01-02T10:00Z; the task id is its start in ms
task(data, A, [
  { ts: A, type: 'say', say: 'text', text: 'Add a health endpoint', images: [], files: [] },
  api(A + 1000, 1200, 150, 5000, 800, 0.02),                       // tokensIn excludes the cache in classic Cline
  { ts: A + 1500, type: 'say', say: 'checkpoint_created' },
  { ts: A + 2000, type: 'say', say: 'reasoning', text: 'thinking' },
  { ts: A + 3000, type: 'say', say: 'text', text: 'I will edit the file.' },
  { ts: A + 3500, type: 'say', say: 'text', text: 'partial', partial: true },
  { ts: A + 4000, type: 'say', say: 'tool', text: JSON.stringify({ tool: 'editedExistingFile', path: 'src/main.js', diff: '-a\n+b' }) },
  { ts: A + 5000, type: 'say', say: 'command', text: 'npm test' },
  { ts: A + 9000, type: 'ask', ask: 'command_output', text: 'ok' },
  api(A + 10000, 1500, 90, 6000, 0, 0.015),
  { ts: A + 12000, type: 'say', say: 'subagent_usage', text: JSON.stringify({ source: 'subagents', tokensIn: 500, tokensOut: 60, cacheWrites: 0, cacheReads: 100, cost: 0.004 }) },
  { ts: A + 13000, type: 'say', say: 'task_progress', text: '- [x] add endpoint' },   // the model's todo list, not a prompt
  { ts: A + 14000, type: 'say', say: 'completion_result', text: 'Done' },
  { ts: A + 60000, type: 'say', say: 'user_feedback', text: 'Now refactor it', images: [], files: [] },
  api(A + 61000, 1700, 20, 7000, 0, 0.001, { cancelReason: 'user_cancelled' }),
  { ts: A + 62000, type: 'ask', ask: 'resume_task', text: '' },
], [{ ts: A, model_id: 'claude-sonnet-5-5', model_provider_id: 'anthropic', mode: 'act' }, { ts: A + 600000, model_id: 'claude-haiku-5-5', model_provider_id: 'anthropic', mode: 'plan' }]);
// ---- classic task from 2025: outside the year ----
const OLD = Date.UTC(2025, 5, 1, 10);
task(data, OLD, [{ ts: OLD, type: 'say', say: 'text', text: 'Old task' }, api(OLD + 1000, 100, 10, 0, 0, 0.001)],
  [{ ts: OLD, model_id: 'gpt-5.4', model_provider_id: 'openai-native', mode: 'act' }]);
w(path.join(data, 'state', 'taskHistory.json'), [
  { id: String(A), ts: A + 62000, task: 'Add a health endpoint', tokensIn: 4900, tokensOut: 320, cacheWrites: 800, cacheReads: 18100, totalCost: 0.04, cwdOnTaskInitialization: '/Users/alice/proj-a' },
  { id: String(OLD), ts: OLD + 1000, task: 'Old task', tokensIn: 100, tokensOut: 10, cacheWrites: 0, cacheReads: 0, totalCost: 0.001, cwdOnTaskInitialization: '/Users/alice/proj-a' },
]);

// ---- classic task B (VS Code globalStorage): Read + an MCP call ----
const B = Date.UTC(2026, 0, 5, 12);
task(vsc, B, [
  { ts: B, type: 'say', say: 'text', text: 'Explain main.js' },
  api(B + 500, 900, 40, 0, 0, 0.003),
  { ts: B + 800, type: 'say', say: 'tool', text: JSON.stringify({ tool: 'readFile', path: '/Users/alice/proj-b/main.js' }) },
  { ts: B + 1000, type: 'ask', ask: 'use_mcp_server', text: JSON.stringify({ type: 'use_mcp_tool', serverName: 'github', toolName: 'search_issues', arguments: '{}' }) },
  { ts: B + 1500, type: 'say', say: 'text', text: 'It starts the server.' },
  { ts: B + 2000, type: 'say', say: 'completion_result', text: 'ok' },
], [{ ts: B, model_id: 'gpt-5.4', model_provider_id: 'openai-native', mode: 'act' }]);
w(path.join(vsc, 'state', 'taskHistory.json'), [{ id: String(B), ts: B + 2000, task: 'Explain main.js', tokensIn: 900, tokensOut: 40, cacheWrites: 0, cacheReads: 0, totalCost: 0.003, cwdOnTaskInitialization: '/Users/alice/proj-b' }]);

// ---- SDK sessions ----
const dbFile = path.join(data, 'db', 'sessions.db');
fs.mkdirSync(path.dirname(dbFile), { recursive: true });
const db = new DatabaseSync(dbFile);
db.exec(`CREATE TABLE sessions (
 session_id TEXT PRIMARY KEY, source TEXT NOT NULL, pid INTEGER NOT NULL, started_at TEXT NOT NULL, ended_at TEXT, exit_code INTEGER,
 status TEXT NOT NULL, status_lock INTEGER NOT NULL DEFAULT 0, interactive INTEGER NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
 cwd TEXT NOT NULL, workspace_root TEXT NOT NULL, team_name TEXT, enable_tools INTEGER NOT NULL, enable_spawn INTEGER NOT NULL, enable_teams INTEGER NOT NULL,
 parent_session_id TEXT, parent_agent_id TEXT, agent_id TEXT, conversation_id TEXT, is_subagent INTEGER NOT NULL DEFAULT 0, prompt TEXT,
 metadata_json TEXT, transcript_path TEXT NOT NULL DEFAULT '', hook_path TEXT NOT NULL, messages_path TEXT, updated_at TEXT NOT NULL)`);
const ins = db.prepare(`INSERT INTO sessions (session_id, source, pid, started_at, ended_at, exit_code, status, interactive, provider, model, cwd, workspace_root,
  enable_tools, enable_spawn, enable_teams, parent_session_id, agent_id, is_subagent, prompt, metadata_json, hook_path, messages_path, updated_at)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,1,1,0,?,?,?,?,?,'',?,?)`);
const S = '1767607200000_ab12c', SUB = `${S}__sub_agent_1`, IMP = '1767700000000_imp01';
const T = Date.UTC(2026, 0, 5, 10);
// messages_path is absolute on the machine that wrote it; the collector rebuilds it from the ids.
ins.run(S, 'cli', 4242, new Date(T).toISOString(), new Date(T + 300000).toISOString(), 0, 'completed', 1, 'anthropic', 'claude-sonnet-5-5', '/Users/alice/proj-a', '/Users/alice/proj-a', null, null, 0, 'Add a health endpoint', JSON.stringify({ title: 'x' }), `/elsewhere/sessions/${S}/${S}.messages.json`, new Date(T + 300000).toISOString());
ins.run(SUB, 'subagent', 4242, new Date(T + 60000).toISOString(), null, 0, 'completed', 0, 'anthropic', 'claude-haiku-5-5', '/Users/alice/proj-a', '/Users/alice/proj-a', S, 'sub_agent_1', 1, 'search code', null, null, new Date(T + 120000).toISOString());
ins.run(IMP, 'cli', 1, new Date(T + 86400000).toISOString(), null, 0, 'completed', 1, 'anthropic', 'claude-opus-5-5', '/Users/alice/proj-a', '/Users/alice/proj-a', null, null, 0, 'imported',
  JSON.stringify({ importedFrom: { tool: 'claude-code', sourceSessionId: 'abc' } }), null, new Date(T + 86400000).toISOString());
// provider claude-code: Cline drives the Claude Code CLI; the whole session is left to the claude collector
const CC = '1767800000000_cc001';
ins.run(CC, 'cli', 5, new Date(T + 2 * 86400000).toISOString(), null, 0, 'cancelled', 0, 'claude-code', 'sonnet', '/Users/alice/proj-c', '/Users/alice/proj-c', null, null, 0, 'Create hello.txt',
  JSON.stringify({ usage: { inputTokens: 460594, outputTokens: 900, totalCost: 0.74 } }), null, new Date(T + 2 * 86400000).toISOString());
db.close();
const doc = (sid, agent, source, messages) => ({ version: 1, updated_at: new Date(T + 300000).toISOString(), agent, sessionId: sid, origin: { source, mode: 'act', sessionId: sid }, messages });
const sess = path.join(data, 'sessions', S);
w(path.join(sess, `${S}.messages.json`), doc(S, 'lead', 'cli', [
  { role: 'user', content: '<user_input mode="act">Add a health endpoint</user_input>', ts: T + 1000, id: 'm1' },
  { role: 'assistant', content: [{ type: 'text', text: 'Let me look.' }, { type: 'tool_use', id: 'tu1', name: 'run_commands', input: { commands: ['ls src'] } }],
    modelInfo: { id: 'claude-sonnet-5-5', provider: 'anthropic' }, metrics: { inputTokens: 6000, outputTokens: 80, cacheReadTokens: 5000, cacheWriteTokens: 500, cost: 0.02 }, ts: T + 2000, id: 'm2' },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', name: 'run_commands', content: 'main.js' }], ts: T + 3000, id: 'm3' },
  { role: 'assistant', content: [{ type: 'tool_use', id: 'tu2', name: 'spawn_agent', input: { task: 'search code' } }, { type: 'tool_use', id: 'tu3', name: 'editor', input: { path: '/Users/alice/proj-a/src/main.js', command: 'str_replace', new_str: 'b' } }],
    modelInfo: { id: 'claude-sonnet-5-5', provider: 'anthropic' }, metrics: { inputTokens: 6500, outputTokens: 120, cacheReadTokens: 6000, cacheWriteTokens: 0, cost: 0.018 }, ts: T + 10000, id: 'm4' },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu2', content: 'found' }, { type: 'tool_result', tool_use_id: 'tu3', content: 'ok' }], ts: T + 20000, id: 'm5' },
  { role: 'user', content: [{ type: 'text', text: '<mode_notice>Switched to plan mode.</mode_notice>' }], ts: T + 21000, id: 'm5b' },   // service insert, not a prompt
  { role: 'assistant', content: 'Done.', modelInfo: { id: 'claude-sonnet-5-5', provider: 'anthropic' }, metrics: { inputTokens: 7000, outputTokens: 10, cacheReadTokens: 6500, cacheWriteTokens: 0, cost: 0.011 }, ts: T + 30000, id: 'm6' },
]));
w(path.join(sess, 'sub_agent_1.messages.json'), doc(SUB, 'subagent', 'subagent', [
  { role: 'user', content: 'search code', ts: T + 11000 },
  { role: 'assistant', content: [{ type: 'tool_use', id: 'su1', name: 'search_codebase', input: { query: 'TODO' } }], modelInfo: { id: 'claude-haiku-5-5', provider: 'anthropic' },
    metrics: { inputTokens: 2000, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0.001 }, ts: T + 15000 },
]));
w(path.join(data, 'sessions', IMP, `${IMP}.messages.json`), doc(IMP, 'lead', 'cli', [
  { role: 'user', content: '<user_input mode="act">Imported prompt</user_input>', ts: T + 86400000 },
  { role: 'assistant', content: 'Imported reply', modelInfo: { id: 'claude-opus-5-5' }, metrics: { inputTokens: 99999, outputTokens: 999 }, ts: T + 86401000 },
]));
w(path.join(data, 'sessions', CC, `${CC}.messages.json`), doc(CC, 'lead', 'cli', [
  { role: 'user', content: '<user_input mode="act">Create hello.txt</user_input>', ts: T + 2 * 86400000 },
  { role: 'assistant', content: 'Created hello.txt.', modelInfo: { id: 'sonnet', provider: 'claude-code' }, metrics: { inputTokens: 460594, outputTokens: 900, cost: 0.74 }, ts: T + 2 * 86400000 + 5000 },
]));
console.log('ok', home);
