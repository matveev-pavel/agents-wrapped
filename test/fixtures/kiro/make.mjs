// Recreates the synthetic Kiro fixture: node test/fixtures/kiro/make.mjs
//   Library/Application Support/kiro-cli/data.sqlite3  G1 `conversations` (shape taken from a real kiro-cli 1.x database)
//                                                      and G2 `conversations_v2` (one 2026 chat, one 2025 chat that is dropped)
//   .kiro/sessions/cli/<uuid>.json + .jsonl            G3 classic session with real (non-Auto) token counts incl. cache
//   .kiro/sessions/<hash>/sess_*/                      G4 session (CLI 3.x / IDE) and a child session (parent field)
// Tool results, reasoning and the subagent's instruction must not become prompts.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

if (process.env.NODE_TEST_CONTEXT) process.exit(0); // `node --test` also loads this file

const home = path.join(path.dirname(fileURLToPath(import.meta.url)), 'home');
fs.rmSync(path.join(home, 'Library'), { recursive: true, force: true });
fs.rmSync(path.join(home, '.kiro'), { recursive: true, force: true });
const W = (rel, text) => { const p = path.join(home, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
const J = JSON.stringify;
const jl = rows => rows.map(r => J(r)).join('\n') + '\n';

// ---------- G1 / G2: SQLite ----------
const dbPath = path.join(home, 'Library', 'Application Support', 'kiro-cli', 'data.sqlite3');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const db = new DatabaseSync(dbPath);
db.exec(`
CREATE TABLE migrations (id INTEGER PRIMARY KEY, version INTEGER NOT NULL, migration_time INTEGER NOT NULL);
CREATE TABLE history (id INTEGER PRIMARY KEY, command TEXT, shell TEXT, pid INTEGER, session_id TEXT, cwd TEXT, start_time INTEGER, hostname TEXT, exit_code INTEGER, end_time INTEGER, duration INTEGER);
CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE state (key TEXT PRIMARY KEY, value BLOB);
CREATE TABLE conversations (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE conversations_v2 (key TEXT NOT NULL, conversation_id TEXT NOT NULL, value TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (key, conversation_id));
`);
const toolUse = (id, name, args) => ({ id, name, orig_name: name, args, orig_args: args });
const env = cwd => ({ env_state: { operating_system: 'macos', current_working_directory: cwd, environment_variables: [] } });
// one human prompt → [Prompt → ToolUse] then [ToolUseResults → Response]: two model requests
function turn({ cwd, prompt, ts, startMs, tool, reply }) {
  const meta = (mid, s, e, type, names) => ({ request_id: `req-${mid}`, message_id: mid, request_start_timestamp_ms: s, stream_end_timestamp_ms: e,
    time_to_first_chunk: { secs: 1, nanos: 0 }, time_between_chunks: [], user_prompt_length: prompt.length, response_size: 100,
    chat_conversation_type: type, tool_use_ids_and_names: names, model_id: 'auto', message_meta_tags: [] });
  return [
    { user: { additional_context: '<hook output, not typed by a human>', env_context: env(cwd), content: { Prompt: { prompt } }, timestamp: ts, images: null },
      assistant: { ToolUse: { message_id: `${tool.id}-a`, content: 'Looking.', tool_uses: [tool] } },
      request_metadata: meta(`${tool.id}-a`, startMs, startMs + 3000, 'ToolUse', [[tool.id, tool.name]]) },
    { user: { additional_context: '', env_context: env(cwd), content: { ToolUseResults: { tool_use_results: [{ tool_use_id: tool.id, content: [{ Text: 'ok' }], status: 'Success' }] } }, timestamp: null, images: null },
      assistant: { Response: { message_id: `${tool.id}-b`, content: reply } },
      request_metadata: meta(`${tool.id}-b`, startMs + 3500, startMs + 7000, 'NotToolUse', []) },
  ];
}
const convo = (id, history) => ({
  conversation_id: id, next_message: null, history, valid_history_range: [0, history.length], transcript: [], tools: {},
  context_manager: { max_context_files_size: 150000, current_profile: 'default', paths: ['AmazonQ.md'], hooks: {} },
  context_message_length: null, latest_summary: null,
  model_info: { model_name: 'Auto', description: 'Models chosen by task', model_id: 'auto', context_window_tokens: 200000, rate_multiplier: 1, rate_unit: 'credit' },
  file_line_tracker: {}, checkpoint_manager: null, mcp_enabled: true,
  user_turn_metadata: { continuation_id: 'c', requests: [], usage_info: [{ value: 0.0302, unit: 'credit', unit_plural: 'credits' }] }, // last turn only
});
const T0 = Date.UTC(2026, 10, 3, 9, 0, 0);
db.prepare('INSERT INTO conversations (key, value) VALUES (?, ?)').run('/home/alice/proj-a', J(convo('11111111-0000-4000-8000-000000000001',
  turn({ cwd: '/home/alice/proj-a', prompt: 'list files', ts: '2026-11-03T10:00:00.123456+01:00', startMs: T0, tool: toolUse('tooluse_aaa', 'execute_bash', { command: 'ls -la', summary: 'List files' }), reply: 'Two files.' }))));
const T1 = Date.UTC(2026, 10, 5, 14, 0, 0);
const v2 = db.prepare('INSERT INTO conversations_v2 (key, conversation_id, value, created_at, updated_at) VALUES (?,?,?,?,?)');
v2.run('/home/alice/proj-b', '22222222-0000-4000-8000-000000000001', J(convo('22222222-0000-4000-8000-000000000001',
  turn({ cwd: '/home/alice/proj-b', prompt: 'add a README', ts: '2026-11-05T15:00:00.000000+01:00', startMs: T1, tool: toolUse('tooluse_bbb', 'fs_write', { command: 'create', path: '/home/alice/proj-b/README.md', file_text: '# b' }), reply: 'README created.' }))), T1, T1 + 9000);
const OLD = Date.UTC(2025, 5, 1, 9, 0, 0);
v2.run('/home/alice/proj-b', '22222222-0000-4000-8000-000000000002', J(convo('22222222-0000-4000-8000-000000000002',
  turn({ cwd: '/home/alice/proj-b', prompt: 'old chat', ts: '2025-06-01T11:00:00.000000+02:00', startMs: OLD, tool: toolUse('tooluse_ccc', 'fs_read', { path: 'a' }), reply: 'Old.' }))), OLD, OLD + 9000);
db.exec('INSERT INTO migrations VALUES (1,0,1766051305),(8,7,1766051384);');
db.close();

// ---------- G3: classic CLI session, real token counts (non-Auto model) ----------
const sidC = '33333333-2222-4333-8444-555555555555';
W(`.kiro/sessions/cli/${sidC}.json`, J({
  session_id: sidC, cwd: '/home/alice/proj-a', title: 'Fix the parser', created_at: '2026-11-10T08:00:00Z', updated_at: '2026-11-10T08:07:30Z',
  session_state: {
    rts_model_state: { model_info: { model_id: 'claude-sonnet-4.5', context_window_tokens: 200000 } },
    conversation_metadata: { user_turn_metadatas: [{
      input_token_count: 1200, output_token_count: 300, cache_read_input_token_count: 5000, cache_write_input_token_count: 800,
      end_timestamp: '2026-11-10T08:07:25Z', total_request_count: 2, message_ids: ['m-asst-1', 'm-asst-2'],
      context_usage_percentage: 9.5, user_prompt_length: 24, assistant_response_length: 300, request_attempts: 2,
      metering_usage: [{ value: 0.0313, unit: 'credit' }],
    }] },
  },
}, null, 2));
W(`.kiro/sessions/cli/${sidC}.jsonl`, jl([
  { version: 'v1', kind: 'Prompt', data: { message_id: 'm-user-1', content: [{ kind: 'text', data: 'please fix the parser' }], meta: { timestamp: Date.UTC(2026, 10, 10, 8, 0, 5) / 1000 } } },
  { version: 'v1', kind: 'AssistantMessage', data: { message_id: 'm-asst-1', content: [{ kind: 'text', data: 'Reading the file.' }, { kind: 'toolUse', data: { toolUseId: 't1', name: 'fs_read', input: { path: 'parser.js' } } }] } },
  { version: 'v1', kind: 'ToolResults', data: { message_id: 'm-tr-1', content: [{ kind: 'toolResult', data: { toolUseId: 't1', content: [{ kind: 'text', data: 'function parse(){}' }], status: 'success' } }] } },
  { version: 'v1', kind: 'AssistantMessage', data: { message_id: 'm-asst-2', content: [{ kind: 'text', data: 'Fixed.' }] } },
]));

// ---------- G4: CLI 3.x / IDE 1.x ----------
const ev = (t, payload) => ({ id: `e-${t}`, timestamp: t, payload });
const g4 = '.kiro/sessions/0f3a9c5e1d7b';
W(`${g4}/sess_a1b2c3d4e5f6/session.json`, J({ schemaVersion: '1.0.0', id: 'sess_a1b2c3d4e5f6', title: 'Add tests', modelId: 'claude-sonnet-4.5',
  workspacePaths: ['/home/alice/proj-a'], createdAt: '2026-11-12T09:00:00.000Z', lastModifiedAt: '2026-11-12T09:06:00.000Z' }, null, 2));
W(`${g4}/sess_a1b2c3d4e5f6/messages.jsonl`, jl([
  ev('2026-11-12T09:00:00.000Z', { type: 'user', content: 'write unit tests for utils' }),
  ev('2026-11-12T09:00:01.000Z', { type: 'turn_start', executionId: 'exec-1' }),
  ev('2026-11-12T09:00:02.000Z', { type: 'assistant', operationType: 'Reasoning', content: 'thinking...' }),
  ev('2026-11-12T09:00:03.000Z', { type: 'assistant', content: 'I will read utils first.' }),
  ev('2026-11-12T09:00:04.000Z', { type: 'tool_call', toolName: 'readFile', toolCallId: 'c1', args: { path: 'utils.js' } }),
  ev('2026-11-12T09:00:05.000Z', { type: 'tool_result', toolCallId: 'c1', content: 'export const a = 1' }),
  ev('2026-11-12T09:00:20.000Z', { type: 'assistant', content: 'Tests added.' }),
  ev('2026-11-12T09:00:21.000Z', { type: 'usage_summary', elapsedTime: 21000, requestIds: ['r1'], promptTurnSummaries: [{ unit: 'credit', usage: 0.2, usedTools: ['readFile'] }] }),
  ev('2026-11-12T09:00:22.000Z', { type: 'usage_summary', elapsedTime: 22000, requestIds: ['r1', 'r2'], promptTurnSummaries: [{ unit: 'credit', usage: 0.42, usedTools: ['readFile'] }] }),
  ev('2026-11-12T09:00:22.500Z', { type: 'turn_end' }),
]));
W(`${g4}/sess_child000001/session.json`, J({ schemaVersion: '1.0.0', id: 'sess_child000001', parentSessionId: 'sess_a1b2c3d4e5f6', title: 'Run tests',
  modelId: 'claude-sonnet-4.5', workspacePaths: ['/home/alice/proj-a'], createdAt: '2026-11-12T09:01:00.000Z', lastModifiedAt: '2026-11-12T09:02:00.000Z' }, null, 2));
W(`${g4}/sess_child000001/messages.jsonl`, jl([
  ev('2026-11-12T09:01:00.000Z', { type: 'user', content: 'run the test suite and report failures' }),
  ev('2026-11-12T09:01:02.000Z', { type: 'tool_call', toolName: 'runCommand', toolCallId: 'k1', args: { command: 'npm test' } }),
  ev('2026-11-12T09:01:30.000Z', { type: 'assistant', content: 'All green.' }),
]));
console.log('wrote', home);
