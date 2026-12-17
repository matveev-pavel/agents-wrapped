// Recreates the synthetic Warp fixture (Linux layout): node test/fixtures/warp/make.mjs
//   home/.local/state/warp-terminal/warp.sqlite
// Schema: crates/persistence/src/schema.rs (warpdotdev/warp @ 09422e8); protobuf hand-encoded from warp-proto-apis @ c70916a (task.proto).
//   C1  human conversation: 2 prompts, shell + subagent task (separate Task with parent_task_id), Esc (outcome CANCELED),
//       per-type token split in total_charged_usage
//   C2  orchestration child (parent_conversation_id), its query comes from the parent agent: not a prompt
//   C3  BYOK conversation, only per-model token totals (no type split), file edits + new file, MCP tool
//   C4  2025 conversation: dropped
//   C5  evicted conversation: only its ai_queries rows remain (one human query, one AutoCodeDiffQuery)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

if (process.env.NODE_TEST_CONTEXT) process.exit(0); // `node --test` also loads this file

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'home', '.local', 'state', 'warp-terminal');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, 'warp.sqlite');
for (const s of ['', '-wal', '-shm']) fs.rmSync(file + s, { force: true });

// ---- minimal protobuf encoder ----
const varint = n => { n = BigInt(n); const out = []; while (n > 0x7fn) { out.push(Number(n & 0x7fn) | 0x80); n >>= 7n; } out.push(Number(n)); return Buffer.from(out); };
const tag = (f, wt) => varint((f << 3) | wt);
const str = (f, s) => { const b = Buffer.from(s, 'utf8'); return Buffer.concat([tag(f, 2), varint(b.length), b]); };
const msgf = (f, ...parts) => { const b = Buffer.concat(parts); return Buffer.concat([tag(f, 2), varint(b.length), b]); };
const int = (f, n) => Buffer.concat([tag(f, 0), varint(n)]);
const ts = (f, iso) => { const ms = Date.parse(iso); return msgf(f, int(1, Math.floor(ms / 1000)), int(2, (ms % 1000) * 1e6)); };
const cat = (...b) => Buffer.concat(b);

// Message { id=1, task_id=11, request_id=13, timestamp=14, oneof: user_query=2, agent_output=3, tool_call=4, tool_call_result=5,
//           system_query=9, model_used=25, request_metadata=30 }  — each wrapped as Task.messages (field 5)
const head = (id, task, req, iso) => cat(str(1, id), str(11, task), str(13, req), ts(14, iso));
const M = (id, task, req, iso, body) => msgf(5, head(id, task, req, iso), body);
// UserQuery { query=1, context=2 { directory=1 { pwd=1 } }, origin=6 { warp_client=1 | parent_agent=3 { parent_run_id=1 } } }
const userQuery = (q, pwd, origin = msgf(6, msgf(1))) => msgf(2, str(1, q), msgf(2, msgf(1, str(1, pwd))), origin);
const agentOut = t => msgf(3, str(1, t));
const modelUsed = m => msgf(25, str(1, m), str(2, m));
const reqMeta = outcome => msgf(30, int(4, outcome)); // 1 COMPLETED, 2 CANCELED, 3 ERRORED
// ToolCall { tool_call_id=1, run_shell_command=2 { command=1 }, read_files=5 { files=1 { name=1 } },
//            apply_file_diffs=6 { diffs=2 { file_path=1, search=2, replace=3 }, new_files=3 { file_path=1, content=2 } },
//            call_mcp_tool=12 { name=1, server_id=3 }, subagent=19 { task_id=1, payload=2 } }
const tool = (id, body) => msgf(4, str(1, id), body);
const task = (id, desc, parent, messages) => cat(str(1, id), str(2, desc), parent ? msgf(3, str(1, parent)) : Buffer.alloc(0), ...messages);

const db = new DatabaseSync(file);
db.exec(`
CREATE TABLE agent_conversations (id INTEGER PRIMARY KEY NOT NULL, conversation_id TEXT NOT NULL, conversation_data TEXT NOT NULL, last_modified_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP, summary TEXT);
CREATE UNIQUE INDEX ux_agent_conversations_conversation_id ON agent_conversations (conversation_id);
CREATE TABLE agent_tasks (id INTEGER PRIMARY KEY NOT NULL, conversation_id TEXT NOT NULL, task_id TEXT NOT NULL, task BLOB NOT NULL, last_modified_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE UNIQUE INDEX ux_agent_tasks_task_id ON agent_tasks (task_id);
CREATE TABLE ai_queries (id INTEGER PRIMARY KEY NOT NULL, exchange_id TEXT NOT NULL, conversation_id TEXT NOT NULL, start_ts TIMESTAMP NOT NULL, input TEXT NOT NULL, working_directory TEXT, output_status TEXT NOT NULL, model_id TEXT NOT NULL DEFAULT '', planning_model_id TEXT NOT NULL DEFAULT '', coding_model_id TEXT NOT NULL DEFAULT '');
`);
const conv = db.prepare('INSERT INTO agent_conversations (conversation_id, conversation_data, last_modified_at, summary) VALUES (?,?,?,?)');
const addTask = db.prepare('INSERT INTO agent_tasks (conversation_id, task_id, task, last_modified_at) VALUES (?,?,?,?)');
const query = db.prepare('INSERT INTO ai_queries (exchange_id, conversation_id, start_ts, input, working_directory, output_status, model_id) VALUES (?,?,?,?,?,?,?)');
const usage = (tokens, charged) => ({ conversation_usage_metadata: { was_summarized: false, credits_spent: 3.5, total_billed_cost_in_cents: 4.2, total_charged_usage: charged, token_usage: tokens } });
const tok = (model_id, warp, byok) => ({ model_id, warp_tokens: warp, byok_tokens: byok, custom_endpoint_tokens: 0, warp_token_usage_by_category: {}, byok_token_usage_by_category: {}, custom_endpoint_token_usage_by_category: {} });
const q = text => JSON.stringify([{ Query: { text, context: [], referenced_attachments: {} } }]);

// C1
const C1 = 'c1111111-1111-4111-8111-111111111111';
conv.run(C1, JSON.stringify({ server_conversation_token: 'tok-1', ...usage([tok('claude-opus-4-5', 52000, 0)],
  { input_tokens: 4000, output_tokens: 1500, input_cache_read_tokens: 40000, input_cache_write_tokens: 6500 }) }),
  '2026-03-02 09:10:02', JSON.stringify({ title: 'Fix build', initial_working_directory: '/home/alice/proj-a' }));
addTask.run(C1, 't-root-1', task('t-root-1', 'Fix build', null, [
  M('m1', 't-root-1', 'r1', '2026-03-02T09:00:00Z', userQuery('fix the build', '/home/alice/proj-a')),
  M('m2', 't-root-1', 'r1', '2026-03-02T09:00:01Z', modelUsed('claude-opus-4-5')),
  M('m3', 't-root-1', 'r1', '2026-03-02T09:00:03Z', tool('tc1', msgf(2, str(1, 'npm run build')))),
  M('m4', 't-root-1', 'r2', '2026-03-02T09:00:20Z', msgf(5, str(1, 'tc1'), msgf(2, str(3, 'npm run build'), msgf(5, str(1, 'ok'), int(2, 1))))),
  M('m5', 't-root-1', 'r2', '2026-03-02T09:00:22Z', tool('tc2', msgf(19, str(1, 't-sub-1'), str(2, 'research')))),
  M('m6', 't-root-1', 'r3', '2026-03-02T09:02:00Z', agentOut('Build fixed.')),
  M('m7', 't-root-1', 'r3', '2026-03-02T09:02:01Z', reqMeta(1)),
  M('m8', 't-root-1', 'r4', '2026-03-02T09:10:00Z', userQuery('now run the tests', '/home/alice/proj-a')),
  M('m9', 't-root-1', 'r4', '2026-03-02T09:10:02Z', reqMeta(2)),
]), '2026-03-02 09:10:02');
addTask.run(C1, 't-sub-1', task('t-sub-1', 'research', 't-root-1', [
  M('s1', 't-sub-1', 'r2', '2026-03-02T09:00:23Z', msgf(9)), // SystemQuery: not a prompt
  M('s2', 't-sub-1', 'r2', '2026-03-02T09:00:30Z', tool('tc3', msgf(5, msgf(1, str(1, '/home/alice/proj-a/src/main.rs'))))),
  M('s3', 't-sub-1', 'r2', '2026-03-02T09:01:00Z', agentOut('found it')),
]), '2026-03-02 09:02:00');
query.run('x1', C1, '2026-03-02 09:00:00', q('fix the build'), '/home/alice/proj-a', '"Completed"', 'claude-opus-4-5');
query.run('x2', C1, '2026-03-02 09:10:00', q('now run the tests'), '/home/alice/proj-a', '"Cancelled"', 'claude-opus-4-5');

// C2: orchestration child
const C2 = 'c2222222-2222-4222-8222-222222222222';
conv.run(C2, JSON.stringify({ server_conversation_token: 'tok-2', parent_conversation_id: C1, parent_agent_id: 'tok-1', agent_name: 'reviewer',
  ...usage([tok('gpt-5', 0, 9000)], null) }), '2026-03-02 09:05:00', null);
addTask.run(C2, 't-root-2', task('t-root-2', 'Review', null, [
  M('n1', 't-root-2', 'q1', '2026-03-02T09:03:00Z', userQuery('review the diff', '/home/alice/proj-a', msgf(6, msgf(3, str(1, 'run-1'))))),
  M('n2', 't-root-2', 'q1', '2026-03-02T09:05:00Z', agentOut('LGTM')),
]), '2026-03-02 09:05:00');

// C3: BYOK, totals only; edits, a new file and an MCP tool
const C3 = 'c3333333-3333-4333-8333-333333333333';
conv.run(C3, JSON.stringify({ server_conversation_token: 'tok-3', ...usage([tok('claude-sonnet-4-5', 0, 7000)], null) }), '2026-03-09 15:00:10', null);
addTask.run(C3, 't-root-3', task('t-root-3', 'explain makefile', null, [
  M('p1', 't-root-3', 'q1', '2026-03-09T15:00:00Z', userQuery('explain the makefile and add a target', '/home/alice/proj-b')),
  M('p2', 't-root-3', 'q1', '2026-03-09T15:00:01Z', modelUsed('claude-sonnet-4-5')),
  M('p3', 't-root-3', 'q1', '2026-03-09T15:00:05Z', tool('tc4', msgf(6, msgf(2, str(1, '/home/alice/proj-b/Makefile'), str(2, 'all:'), str(3, 'all: build\nbuild:')),
    msgf(3, str(1, '/home/alice/proj-b/build.sh'), str(2, '#!/bin/sh\nmake\n'))))),
  M('p4', 't-root-3', 'q1', '2026-03-09T15:00:07Z', tool('tc5', msgf(12, str(1, 'create_issue'), str(3, 'github')))),
  M('p5', 't-root-3', 'q1', '2026-03-09T15:00:09Z', agentOut('Added a build target.')),
  M('p6', 't-root-3', 'q1', '2026-03-09T15:00:10Z', reqMeta(1)),
]), '2026-03-09 15:00:10');
query.run('x3', C3, '2026-03-09 15:00:00', q('explain the makefile and add a target'), '/home/alice/proj-b', '"Completed"', 'claude-sonnet-4-5');

// C4: 2025
const C4 = 'c4444444-4444-4444-8444-444444444444';
conv.run(C4, JSON.stringify({ ...usage([tok('claude-sonnet-4-5', 500, 0)], { input_tokens: 400, output_tokens: 100, input_cache_read_tokens: 0, input_cache_write_tokens: 0 }) }), '2025-11-01 10:00:10', null);
addTask.run(C4, 't-root-4', task('t-root-4', 'old', null, [
  M('o1', 't-root-4', 'q1', '2025-11-01T10:00:00Z', userQuery('old question', '/home/alice/proj-b')),
  M('o2', 't-root-4', 'q1', '2025-11-01T10:00:09Z', agentOut('old answer')),
]), '2025-11-01 10:00:10');

// C5: evicted (no agent_conversations row), only the prompt log is left
const C5 = 'c5555555-5555-4555-8555-555555555555';
query.run('x5', C5, '2026-02-01 08:00:00', q('why is CI red'), '/home/alice/proj-a', '"Completed"', 'gpt-5');
query.run('x6', C5, '2026-02-01 08:01:00', JSON.stringify([{ AutoCodeDiffQuery: { text: 'auto diff' } }]), '/home/alice/proj-a', '"Completed"', 'gpt-5');

// C6: across New Year (local times without Z: the boundary is local midnight): 2 of 3 replies in 2026 → 2/3 of the totals
const C6 = 'c6666666-6666-4666-8666-666666666666';
conv.run(C6, JSON.stringify({ ...usage([tok('gpt-5', 3600, 0)], { input_tokens: 3000, output_tokens: 600, input_cache_read_tokens: 0, input_cache_write_tokens: 0 }) }), '2026-01-01 00:15:00', null);
addTask.run(C6, 't-root-6', task('t-root-6', 'new year', null, [
  M('y1', 't-root-6', 'q1', '2025-12-31T23:50:00', userQuery('start before midnight', '/home/alice/proj-b')),
  M('y2', 't-root-6', 'q1', '2025-12-31T23:55:00', agentOut('working')),
  M('y3', 't-root-6', 'q1', '2026-01-01T00:05:00', agentOut('still working')),
  M('y4', 't-root-6', 'q2', '2026-01-01T00:10:00', userQuery('continue after midnight', '/home/alice/proj-b')),
  M('y5', 't-root-6', 'q2', '2026-01-01T00:15:00', agentOut('done')),
]), '2026-01-01 00:15:00');
db.close();
console.log('wrote', file);
