// Recreates the synthetic Codex home: node test/fixtures/codex/make.mjs (output is committed).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

// `node --test` also picks up this file; rewriting the fixture while the test reads it would race.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);

const HOME = path.join(path.dirname(fileURLToPath(import.meta.url)), 'home', '.codex');
fs.rmSync(HOME, { recursive: true, force: true });
const day = path.join(HOME, 'sessions', '2026', '06', '10');
fs.mkdirSync(day, { recursive: true });
fs.mkdirSync(path.join(HOME, 'sessions', '2025', '06', '10'), { recursive: true });
fs.mkdirSync(path.join(HOME, 'archived_sessions'), { recursive: true });
const j = rows => rows.map(r => JSON.stringify(r)).join('\n') + '\n';
const rec = (timestamp, type, payload) => ({ timestamp, type, payload });
const MAIN = '019a0000-0000-7000-8000-000000000001', SUB = '019a0000-0000-7000-8000-000000000002', OLD = '019a0000-0000-7000-8000-000000000003';
const tc = (ts, total, last) => rec(ts, 'event_msg', { type: 'token_count', info: { total_token_usage: total, last_token_usage: last } });
const main = j([
  rec('2026-06-10T10:00:00.000Z', 'session_meta', { id: MAIN, timestamp: '2026-06-10T10:00:00.000Z', cwd: '/Users/alice/proj', originator: 'codex_cli_rs', cli_version: '0.200.0', source: 'cli' }),
  rec('2026-06-10T10:00:00.100Z', 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for /Users/alice/proj\n\n<INSTRUCTIONS>\nBe brief.\n</INSTRUCTIONS>' }] }),
  rec('2026-06-10T10:00:00.200Z', 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n  <cwd>/Users/alice/proj</cwd>\n</environment_context>' }] }),
  rec('2026-06-10T10:00:01.000Z', 'turn_context', { cwd: '/Users/alice/proj', model: 'gpt-6.2-sol' }),
  rec('2026-06-10T10:00:01.000Z', 'event_msg', { type: 'task_started' }),
  rec('2026-06-10T10:00:01.000Z', 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Add tests for the parser' }] }),
  rec('2026-06-10T10:00:01.001Z', 'event_msg', { type: 'user_message', message: 'Add tests for the parser' }),
  rec('2026-06-10T10:00:05.000Z', 'response_item', { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'git commit -m tests' }), call_id: 'c1' }),
  rec('2026-06-10T10:00:06.000Z', 'response_item', { type: 'function_call_output', call_id: 'c1', output: 'ok' }),
  rec('2026-06-10T10:00:07.000Z', 'response_item', { type: 'custom_tool_call', name: 'apply_patch', call_id: 'c2', input: '*** Begin Patch\n*** Add File: test_parser.py\n+import parser\n+def test(): pass\n*** End Patch' }),
  rec('2026-06-10T10:00:08.000Z', 'response_item', { type: 'function_call', name: 'mcp__github__get_issue', arguments: '{}', call_id: 'c3' }),
  tc('2026-06-10T10:00:09.000Z', { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50, reasoning_output_tokens: 10 }, { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50, reasoning_output_tokens: 10 }),
  rec('2026-06-10T10:00:10.000Z', 'event_msg', { type: 'agent_message', message: 'Added two tests.' }),
  rec('2026-06-10T10:00:10.001Z', 'response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Added two tests.' }] }),
  tc('2026-06-10T10:00:11.000Z', { input_tokens: 1500, cached_input_tokens: 1000, output_tokens: 80, reasoning_output_tokens: 10 }, { input_tokens: 500, cached_input_tokens: 400, output_tokens: 30 }),
  rec('2026-06-10T10:00:12.000Z', 'event_msg', { type: 'task_complete' }),
  rec('2026-06-10T10:05:00.000Z', 'event_msg', { type: 'user_message', message: '$review check the tests' }),
  rec('2026-06-10T10:05:30.000Z', 'event_msg', { type: 'turn_aborted', reason: 'interrupted' }),
]);
fs.writeFileSync(path.join(day, `rollout-2026-06-10T10-00-00-${MAIN}.jsonl`), main);
// the same session archived as zstd: counted once
fs.writeFileSync(path.join(HOME, 'archived_sessions', `rollout-2026-06-10T10-00-00-${MAIN}.jsonl.zst`), zlib.zstdCompressSync(Buffer.from(main)));
fs.utimesSync(path.join(HOME, 'archived_sessions', `rollout-2026-06-10T10-00-00-${MAIN}.jsonl.zst`), new Date('2026-06-10T11:00:00Z'), new Date('2026-06-10T11:00:00Z'));
// native subagent: tokens and tools count, its task prompt does not
fs.writeFileSync(path.join(day, `rollout-2026-06-10T10-01-00-${SUB}.jsonl`), j([
  rec('2026-06-10T10:01:00.000Z', 'session_meta', { id: SUB, cwd: '/Users/alice/proj', originator: 'codex_cli_rs', cli_version: '0.200.0',
    source: { subagent: { thread_spawn: { parent_thread_id: MAIN, depth: 1 } } } }),
  rec('2026-06-10T10:01:00.500Z', 'turn_context', { model: 'gpt-6.2-sol' }),
  rec('2026-06-10T10:01:01.000Z', 'event_msg', { type: 'user_message', message: 'Find all parser entry points' }),
  rec('2026-06-10T10:01:02.000Z', 'response_item', { type: 'function_call', name: 'read_file', arguments: JSON.stringify({ path: 'parser.py' }), call_id: 's1' }),
  tc('2026-06-10T10:01:03.000Z', { input_tokens: 200, cached_input_tokens: 0, output_tokens: 20 }, { input_tokens: 200, cached_input_tokens: 0, output_tokens: 20 }),
  rec('2026-06-10T10:01:04.000Z', 'event_msg', { type: 'agent_message', message: 'Two entry points.' }),
]));
// automation run (source "automation", no "Automation ID:" header): its starting message is not a human prompt, a message
// typed into it later is
const AUTO = '019a0000-0000-7000-8000-000000000004';
fs.writeFileSync(path.join(day, `rollout-2026-06-10T12-00-00-${AUTO}.jsonl`), j([
  rec('2026-06-10T12:00:00.000Z', 'session_meta', { id: AUTO, cwd: '/Users/alice/proj', originator: 'Codex Desktop', cli_version: '0.200.0', source: 'automation' }),
  rec('2026-06-10T12:00:00.500Z', 'turn_context', { model: 'gpt-6.2-sol' }),
  rec('2026-06-10T12:00:01.000Z', 'event_msg', { type: 'task_started' }),
  rec('2026-06-10T12:00:01.000Z', 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Check the nightly build and list failures' }] }),
  rec('2026-06-10T12:00:01.001Z', 'event_msg', { type: 'user_message', message: 'Check the nightly build and list failures' }),
  rec('2026-06-10T12:00:20.000Z', 'event_msg', { type: 'agent_message', message: 'Two failures.' }),
  rec('2026-06-10T12:00:21.000Z', 'event_msg', { type: 'task_complete' }),
  rec('2026-06-10T12:30:00.000Z', 'event_msg', { type: 'task_started' }),
  rec('2026-06-10T12:30:00.001Z', 'event_msg', { type: 'user_message', message: 'Fix the first failure' }),
  rec('2026-06-10T12:30:30.000Z', 'event_msg', { type: 'agent_message', message: 'Fixed.' }),
]));
// automation run marked by metadata whose starting message also has the header: the next typed message still counts
const AUTO2 = '019a0000-0000-7000-8000-000000000005';
fs.writeFileSync(path.join(day, `rollout-2026-06-10T13-00-00-${AUTO2}.jsonl`), j([
  rec('2026-06-10T13:00:00.000Z', 'session_meta', { id: AUTO2, cwd: '/Users/alice/proj', originator: 'Codex Desktop', cli_version: '0.200.0', source: 'automation' }),
  rec('2026-06-10T13:00:00.500Z', 'turn_context', { model: 'gpt-6.2-sol' }),
  rec('2026-06-10T13:00:01.000Z', 'event_msg', { type: 'task_started' }),
  rec('2026-06-10T13:00:01.001Z', 'event_msg', { type: 'user_message', message: 'Automation: Nightly\nAutomation ID: nightly-1\nCheck the build' }),
  rec('2026-06-10T13:00:20.000Z', 'event_msg', { type: 'agent_message', message: 'Green.' }),
  rec('2026-06-10T13:00:21.000Z', 'event_msg', { type: 'task_complete' }),
  rec('2026-06-10T13:30:00.000Z', 'event_msg', { type: 'task_started' }),
  rec('2026-06-10T13:30:00.001Z', 'event_msg', { type: 'user_message', message: 'Thanks, now bump the version' }),
]));
// last year: dropped
fs.writeFileSync(path.join(HOME, 'sessions', '2025', '06', '10', `rollout-2025-06-10T10-00-00-${OLD}.jsonl`), j([
  rec('2025-06-10T10:00:00.000Z', 'session_meta', { id: OLD, cwd: '/Users/alice/proj', originator: 'codex_cli_rs', source: 'cli' }),
  rec('2025-06-10T10:00:01.000Z', 'event_msg', { type: 'user_message', message: 'old prompt' }),
  tc('2025-06-10T10:00:02.000Z', { input_tokens: 999, cached_input_tokens: 0, output_tokens: 9 }, null),
]));
