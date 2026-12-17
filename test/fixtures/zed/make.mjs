// Recreates the synthetic Zed fixture: node test/fixtures/zed/make.mjs   (Node >= 22.15: node:sqlite, zlib zstd)
// Collector `zed` (Zed Agent): Library/Application Support/Zed/threads/threads.db
//   - native thread, DbThread 0.3.0, zstd: two prompts, terminal / spawn_agent / canceled edit_file, cache tokens
//   - its subagent (parent_id): first User message is the parent's instruction, not a prompt
//   - Agent 1 thread, 0.2.0 plain JSON, old schema values (no created_at / parent_id / folder_paths), a hidden user message
//   - a 2025 thread: dropped
//   - a thread across New Year: its running token totals are split between the years by replies
// Launcher `zed`: Library/Application Support/Zed/db/0-stable/db.sqlite, table sidebar_threads
//   - the native thread (agent_id NULL: not part of the launcher's stats), a Codex thread (codex-acp) and a Gemini CLI thread (gemini)
// Agent logs for the end-to-end via check: .codex/sessions/2026/12/02/rollout-…-<codex id>.jsonl (via zed)
//   and another Codex session that Zed did not start (direct).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';

if (process.env.NODE_TEST_CONTEXT) process.exit(0); // `node --test` also loads this file

const home = path.join(path.dirname(fileURLToPath(import.meta.url)), 'home');
const zed = path.join(home, 'Library', 'Application Support', 'Zed');
fs.rmSync(path.join(home, 'Library'), { recursive: true, force: true });
fs.rmSync(path.join(home, '.codex'), { recursive: true, force: true });
fs.mkdirSync(path.join(zed, 'threads'), { recursive: true });
fs.mkdirSync(path.join(zed, 'db', '0-stable'), { recursive: true });
const J = JSON.stringify;

// ---------- threads.db (schema after all ALTER TABLEs, crates/agent/src/db.rs) ----------
const db = new DatabaseSync(path.join(zed, 'threads', 'threads.db'));
db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, summary TEXT NOT NULL, updated_at TEXT NOT NULL, data_type TEXT NOT NULL, data BLOB NOT NULL,
  parent_id TEXT, folder_paths TEXT, folder_paths_order TEXT, created_at TEXT);`);
const ins = db.prepare('INSERT INTO threads (id, parent_id, folder_paths, folder_paths_order, summary, updated_at, data_type, data, created_at) VALUES (?,?,?,?,?,?,?,?,?)');
const zstd = o => zstdCompressSync(Buffer.from(J(o)));
const use = (id, name, input) => ({ ToolUse: { id, name, raw_input: J(input), input: { type: 'json', value: input }, is_input_complete: true, thought_signature: null } });
const res = (id, name, text, err = false) => ({ tool_use_id: id, tool_name: name, is_error: err, content: [{ Text: text }], output: null });

const ID1 = 'aaaaaaaa-0000-4000-8000-000000000001', ID2 = 'aaaaaaaa-0000-4000-8000-000000000002';
ins.run(ID1, null, '/home/alice/proj-a', '0', 'Fix the failing test', '2026-12-01T09:10:00+00:00', 'zstd', zstd({
  title: 'Fix the failing test',
  messages: [
    { User: { id: 'u1', content: [{ Text: 'Fix the failing test' }, { Mention: { uri: { File: { abs_path: '/home/alice/proj-a/src/app.py' } }, content: 'def paginate(): ...' } }] } },
    { Agent: { content: [{ Thinking: { text: 'plan', signature: 'sig' } }, { Text: 'Running the tests.' },
        use('t1', 'terminal', { command: 'pytest -q', cd: 'proj-a' }), use('t2', 'spawn_agent', { label: 'search', message: 'find usages' })],
      tool_results: { t1: res('t1', 'terminal', '1 failed'), t2: res('t2', 'spawn_agent', 'done') }, reasoning_details: null } },
    { Agent: { content: [{ Text: 'Fixing.' }, use('t3', 'edit_file', { path: 'proj-a/src/app.py', edits: [{ old_text: 'a', new_text: 'b' }] })],
      tool_results: { t3: res('t3', 'edit_file', 'Tool canceled by user', true) }, reasoning_details: null } },
    { User: { id: 'u2', content: [{ Text: 'Now add a changelog entry' }] } },
    'Resume',
    { Agent: { content: [{ Text: 'Done.' }], tool_results: {}, reasoning_details: null } },
  ],
  updated_at: '2026-12-01T09:10:00+00:00',
  // all requests of the thread; input_tokens excludes cache. request_token_usage = last-request snapshots (not summed)
  cumulative_token_usage: { input_tokens: 1500, output_tokens: 420, cache_creation_input_tokens: 600, cache_read_input_tokens: 9000 },
  request_token_usage: { u1: { input_tokens: 700, output_tokens: 150, cache_read_input_tokens: 4000 }, u2: { input_tokens: 800, output_tokens: 100, cache_read_input_tokens: 5000 } },
  model: { provider: 'anthropic', model: 'claude-sonnet-5-5' }, profile: 'write', subagent_context: null, version: '0.3.0',
}), '2026-12-01T09:00:00+00:00');

ins.run(ID2, ID1, '/home/alice/proj-a', '0', 'search', '2026-12-01T09:04:00+00:00', 'zstd', zstd({
  title: 'search',
  messages: [
    { User: { id: 'u3', content: [{ Text: 'find usages' }] } },
    { Agent: { content: [{ Text: 'Found 3.' }, use('t4', 'read_file', { path: 'proj-a/src/app.py' })], tool_results: { t4: res('t4', 'read_file', '...') }, reasoning_details: null } },
  ],
  updated_at: '2026-12-01T09:04:00+00:00',
  cumulative_token_usage: { input_tokens: 300, output_tokens: 40, cache_read_input_tokens: 1000 },
  request_token_usage: {}, model: { provider: 'anthropic', model: 'claude-haiku-5-5' },
  subagent_context: { parent_thread_id: ID1, depth: 1 }, version: '0.3.0',
}), '2026-12-01T09:03:00+00:00');

// Agent 1 format, plain JSON, old row: created_at / parent_id / folder_paths are NULL
db.prepare('INSERT INTO threads (id, summary, updated_at, data_type, data) VALUES (?,?,?,?,?)').run('legacy-0001', 'Old thread', '2026-06-01T10:00:00Z', 'json', Buffer.from(J({
  version: '0.2.0', summary: 'Old thread', updated_at: '2026-06-01T10:00:00Z',
  messages: [
    { id: 0, role: 'user', segments: [{ type: 'text', text: 'Explain this repo' }], tool_uses: [], tool_results: [], context: '<context>auto-injected files</context>', creases: [], is_hidden: false },
    { id: 1, role: 'user', segments: [{ type: 'text', text: 'Summarize the thread so far' }], tool_uses: [], tool_results: [], context: '', creases: [], is_hidden: true },
    { id: 2, role: 'assistant', segments: [{ type: 'text', text: 'Let me look.' }], tool_uses: [{ id: 'tu1', name: 'list_directory', input: { path: 'proj-b' } }],
      tool_results: [{ tool_use_id: 'tu1', is_error: false, content: 'README.md', output: null }], context: '', creases: [], is_hidden: false },
  ],
  cumulative_token_usage: { input_tokens: 500, output_tokens: 60 },
  request_token_usage: [{ input_tokens: 250, output_tokens: 30 }, { input_tokens: 250, output_tokens: 30 }],
  model: { provider: 'zed.dev', model: 'claude-3-7-sonnet-latest' }, profile: null,
})));

ins.run('aaaaaaaa-0000-4000-8000-000000000009', null, '/home/alice/proj-a', '0', 'Last year', '2025-11-01T10:05:00+00:00', 'zstd', zstd({
  title: 'Last year', messages: [{ User: { id: 'u9', content: [{ Text: 'old prompt' }] } }, { Agent: { content: [{ Text: 'old answer' }], tool_results: {} } }],
  cumulative_token_usage: { input_tokens: 999, output_tokens: 99 }, model: { provider: 'anthropic', model: 'claude-sonnet-5-5' }, version: '0.3.0',
}), '2025-11-01T10:00:00+00:00');

// A thread across New Year (local times without offset: the boundary is local midnight). Items are spread evenly
// 23:00 / 23:40 / 00:20 / 01:00: one reply in each year, so each year gets half of the running totals.
ins.run('aaaaaaaa-0000-4000-8000-00000000000a', null, '/home/alice/proj-b', '0', 'New year', '2026-01-01T01:00:00', 'zstd', zstd({
  title: 'New year',
  messages: [
    { User: { id: 'ny1', content: [{ Text: 'start before midnight' }] } }, { Agent: { content: [{ Text: 'working' }], tool_results: {} } },
    { User: { id: 'ny2', content: [{ Text: 'continue after midnight' }] } }, { Agent: { content: [{ Text: 'done' }], tool_results: {} } },
  ],
  cumulative_token_usage: { input_tokens: 4000, output_tokens: 800 }, model: { provider: 'anthropic', model: 'claude-sonnet-5-5' }, version: '0.3.0',
}), '2025-12-31T23:00:00');
db.close();

// ---------- workspace db.sqlite: sidebar_threads (metadata only) ----------
const CODEX = 'bbbbbbbb-0000-4000-8000-000000000001', GEMINI = 'cccccccc-0000-4000-8000-000000000001';
const w = new DatabaseSync(path.join(zed, 'db', '0-stable', 'db.sqlite'));
w.exec(`CREATE TABLE sidebar_threads (thread_id BLOB PRIMARY KEY, session_id TEXT, agent_id TEXT, title TEXT NOT NULL, updated_at TEXT NOT NULL,
  created_at TEXT, folder_paths TEXT, folder_paths_order TEXT, archived INTEGER DEFAULT 0, main_worktree_paths TEXT, main_worktree_paths_order TEXT,
  remote_connection TEXT, interacted_at TEXT, title_override TEXT, delta_clones TEXT) STRICT;`);
const ws = w.prepare('INSERT INTO sidebar_threads (thread_id, session_id, agent_id, title, updated_at, created_at, folder_paths, folder_paths_order, archived, interacted_at) VALUES (?,?,?,?,?,?,?,?,?,?)');
// the native thread (its own folder here): counted by the zed collector, not in the launcher's threads / projects / dates
ws.run(Buffer.from('0123456789abcdef'), ID1, null, 'Fix the failing test', '2026-12-01T09:10:00+00:00', '2026-12-01T09:00:00+00:00', '/home/alice/proj-native', '0', 0, '2026-12-01T09:10:00+00:00');
ws.run(Buffer.from('fedcba9876543210'), CODEX, 'codex-acp', 'Refactor', '2026-12-02T10:00:00+00:00', '2026-12-02T09:50:00+00:00', '/home/alice/proj-a', '0', 0, '2026-12-02T09:50:00+00:00');
ws.run(Buffer.from('aaaabbbbccccdddd'), GEMINI, 'gemini', 'Docs', '2026-12-03T10:00:00+00:00', '2026-12-03T09:50:00+00:00', '/home/alice/proj-b', '0', 1, '2026-12-03T09:50:00+00:00');
w.close();

// ---------- Codex logs: one session started from Zed, one directly ----------
function rollout(id, iso, prompt) {
  const t0 = Date.parse(iso), at = s => new Date(t0 + s * 1000).toISOString();
  const [d, tm] = iso.slice(0, 19).split('T');
  const dir = path.join(home, '.codex', 'sessions', ...d.split('-'));
  fs.mkdirSync(dir, { recursive: true });
  const usage = (i, c, o) => ({ input_tokens: i, cached_input_tokens: c, output_tokens: o, reasoning_output_tokens: 0, total_tokens: i + o });
  const lines = [
    { timestamp: at(0), type: 'session_meta', payload: { id, timestamp: at(0), cwd: '/home/alice/proj-a', originator: 'codex_cli_rs', cli_version: '0.200.0', source: 'cli' } },
    { timestamp: at(0), type: 'turn_context', payload: { cwd: '/home/alice/proj-a', model: 'gpt-6.2-sol' } },
    { timestamp: at(1), type: 'event_msg', payload: { type: 'user_message', message: prompt } },
    { timestamp: at(3), type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: J({ cmd: 'ls' }), call_id: 'c1-' + id } },
    { timestamp: at(5), type: 'event_msg', payload: { type: 'agent_message', message: 'Done.' } },
    { timestamp: at(6), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: usage(1000, 600, 50), last_token_usage: usage(1000, 600, 50) } } },
  ];
  fs.writeFileSync(path.join(dir, `rollout-${d}T${tm.replace(/:/g, '-')}-${id}.jsonl`), lines.map(l => J(l)).join('\n') + '\n');
}
rollout(CODEX, '2026-12-02T09:50:00Z', 'Refactor the parser');
rollout('dddddddd-0000-4000-8000-000000000001', '2026-12-02T15:00:00Z', 'Write a README');
console.log('wrote', zed);
