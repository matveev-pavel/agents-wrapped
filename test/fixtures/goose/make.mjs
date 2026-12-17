// Recreates the synthetic Goose database (schema v18): node test/fixtures/goose/make.mjs
// Sessions: a normal one (Anthropic, cache tokens, a per-turn context message that is not a prompt), its subagent,
// an OpenAI one with an extension (MCP) tool, one through the Codex CLI provider (left to Codex's logs) and one from
// 2025 that must be dropped.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

if (process.env.NODE_TEST_CONTEXT) process.exit(0); // `node --test` also loads this file

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'home', '.local', 'share', 'goose', 'sessions');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, 'sessions.db');
for (const s of ['', '-wal', '-shm']) fs.rmSync(file + s, { force: true });
const db = new DatabaseSync(file);
db.exec(`
CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE sessions (
  id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '',
  user_set_name BOOLEAN DEFAULT FALSE, session_type TEXT NOT NULL DEFAULT 'user',
  working_dir TEXT NOT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, extension_data TEXT DEFAULT '{}',
  total_tokens INTEGER, input_tokens INTEGER, output_tokens INTEGER,
  cache_read_tokens INTEGER, cache_write_tokens INTEGER,
  accumulated_total_tokens INTEGER, accumulated_input_tokens INTEGER, accumulated_output_tokens INTEGER,
  accumulated_cache_read_tokens INTEGER, accumulated_cache_write_tokens INTEGER, accumulated_cost REAL,
  schedule_id TEXT, recipe_json TEXT, user_recipe_values_json TEXT, provider_name TEXT,
  model_config_json TEXT, goose_mode TEXT NOT NULL DEFAULT 'auto', archived_at TIMESTAMP,
  project_id TEXT, parent_session_id TEXT, system_prompt_override TEXT,
  system_prompt_extras_json TEXT, container_id TEXT, thread_id TEXT);
CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT, session_id TEXT NOT NULL REFERENCES sessions(id),
  role TEXT NOT NULL, content_json TEXT NOT NULL, created_timestamp INTEGER NOT NULL,
  timestamp TIMESTAMP DEFAULT CURRENT_TIMESTAMP, tokens INTEGER, metadata_json TEXT);
CREATE TABLE usage_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  created_timestamp INTEGER NOT NULL, model TEXT, input_tokens INTEGER, output_tokens INTEGER,
  total_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost REAL,
  cost_source TEXT, is_compaction INTEGER DEFAULT 0);
CREATE TABLE session_tags (session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (session_id, key));
INSERT INTO schema_version(version, applied_at) VALUES (18, '2026-12-01 09:00:00');
`);
const J = JSON.stringify;
const cfg = m => J({ model_name: m, context_limit: null, temperature: null, max_tokens: null, toolshim: false, toolshim_model: null });
const sess = db.prepare(`INSERT INTO sessions (id, session_type, working_dir, created_at, updated_at, parent_session_id, provider_name, model_config_json,
  input_tokens, output_tokens, accumulated_input_tokens, accumulated_output_tokens, accumulated_cache_read_tokens, accumulated_cache_write_tokens)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
const msg = db.prepare('INSERT INTO messages (message_id, session_id, role, content_json, created_timestamp, metadata_json) VALUES (?,?,?,?,?,?)');
const led = db.prepare(`INSERT INTO usage_ledger (session_id, created_timestamp, model, input_tokens, output_tokens, total_tokens, cache_read_tokens, cache_write_tokens, cost, cost_source)
  VALUES (?,?,?,?,?,?,?,?,?,?)`);
const vis = J({ userVisible: true, agentVisible: true });
const text = t => J([{ type: 'text', text: t }]);
const call = (id, name, args, extra = []) => J([...extra, { type: 'toolRequest', id, toolCall: { status: 'success', value: { name, arguments: args } } }]);
const result = (id, out) => J([{ type: 'toolResponse', id, toolResult: { status: 'success', value: { content: [{ type: 'text', text: out }], isError: false } } }]);
const T = Date.UTC(2026, 11, 1, 9, 0, 0) / 1000; // created_timestamp: Unix seconds, UTC

// 1: normal session. input_tokens INCLUDE cache: 4000 = 400 uncached + 3000 read + 600 write.
sess.run('20261201_1', 'user', '/home/alice/proj-a', '2026-12-01 09:00:00', '2026-12-01 09:10:00', null, 'anthropic', cfg('claude-sonnet-5-5'),
  4500, 50, 8500, 150, 6600, 600);
msg.run('m1', '20261201_1', 'user', text('Fix the failing test'), T, vis);
msg.run('m2', '20261201_1', 'assistant', call('call_1', 'shell', { command: 'npm test' }), T + 10,
  J({ userVisible: true, agentVisible: true, inference: { provider: 'anthropic', requestedModel: 'claude-sonnet-5-5', resolvedModel: 'claude-sonnet-5-5-20261101' } }));
msg.run('m3', '20261201_1', 'user', result('call_1', '1 failed'), T + 20, vis);
msg.run('m4', '20261201_1', 'assistant', call('call_2', 'edit', { path: '/home/alice/proj-a/src/app.py', before: 'a', after: 'b\nc' }, [{ type: 'text', text: 'Fixed.' }]), T + 60, vis);
msg.run('m5', '20261201_1', 'user', text('Thanks, now add a changelog entry'), T + 600, vis);
msg.run('m6', '20261201_1', 'user', text('<turn context injected by goose>'), T + 601, J({ userVisible: false, agentVisible: true, turnContext: true }));
msg.run('m7', '20261201_1', 'assistant', call('call_3', 'delegate', { instructions: 'read changelog', async: false }), T + 610, vis);
led.run('20261201_1', T + 10, 'claude-sonnet-5-5', 4000, 100, 4100, 3000, 600, 0.03, 'estimated');
led.run('20261201_1', T + 60, 'claude-sonnet-5-5', 4500, 50, 4550, 3600, 0, 0.02, 'estimated');
db.prepare("INSERT INTO session_tags VALUES ('20261201_1', 'client', 'goose-cli')").run();

// 2: subagent of 1 (its first user message is the parent's instruction, not a human)
sess.run('20261201_2', 'sub_agent', '/home/alice/proj-a', '2026-12-01 09:10:05', '2026-12-01 09:12:00', '20261201_1', 'anthropic', cfg('claude-haiku-5-5'),
  1000, 100, 1000, 100, 0, 0);
msg.run('s1', '20261201_2', 'user', text('read changelog'), T + 605, vis);
msg.run('s2', '20261201_2', 'assistant', call('call_s', 'shell', { command: 'cat CHANGELOG.md' }), T + 620, vis);
led.run('20261201_2', T + 620, 'claude-haiku-5-5', 1000, 100, 1100, 0, 0, null, null);

// 3: OpenAI session (prompt_tokens include cached_tokens), extension tool github__create_issue = MCP
sess.run('20261202_1', 'user', '/home/alice/proj-b', '2026-12-02 12:00:00', '2026-12-02 12:02:00', null, 'openai', cfg('gpt-6.2-sol'),
  800, 100, 800, 100, 512, 0);
msg.run('o1', '20261202_1', 'user', text('Open an issue for the docs'), T + 86400 + 3 * 3600, vis);
msg.run('o2', '20261202_1', 'assistant', call('call_o', 'github__create_issue', { title: 'Docs' }, [{ type: 'text', text: 'Opening it.' }]), T + 86400 + 3 * 3600 + 60, vis);
led.run('20261202_1', T + 86400 + 3 * 3600 + 60, 'gpt-6.2-sol', 800, 100, 900, 512, 0, null, null);

// 5: provider codex (Goose drives the Codex CLI): Codex's own logs have this session, so Goose skips it, ledger included
sess.run('20261203_1', 'user', '/home/alice/proj-b', '2026-12-03 10:00:00', '2026-12-03 10:01:00', null, 'codex', cfg('gpt-5.5'),
  900, 90, 900, 90, 0, 0);
msg.run('c1', '20261203_1', 'user', text('Summarize the README'), T + 2 * 86400 + 3600, vis);
msg.run('c2', '20261203_1', 'assistant', text('It is a CLI.'), T + 2 * 86400 + 3660, vis);
led.run('20261203_1', T + 2 * 86400 + 3660, 'gpt-5.5', 900, 90, 990, 0, 0, 0.14, 'estimated');

// 4: 2025 session: dropped
const OLD = Date.UTC(2025, 10, 10, 10, 0, 0) / 1000;
sess.run('20251110_1', 'user', '/home/alice/proj-a', '2025-11-10 10:00:00', '2025-11-10 10:05:00', null, 'anthropic', cfg('claude-sonnet-5-5'),
  500, 50, 500, 50, 0, 0);
msg.run('x1', '20251110_1', 'user', text('Old question'), OLD, vis);
msg.run('x2', '20251110_1', 'assistant', text('Old answer'), OLD + 30, vis);
led.run('20251110_1', OLD + 30, 'claude-sonnet-5-5', 500, 50, 550, 0, 0, null, null);
db.close();
console.log('wrote', file);
