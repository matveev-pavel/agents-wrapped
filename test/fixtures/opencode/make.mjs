// Recreates the synthetic OpenCode database: node test/fixtures/opencode/make.mjs
// v2 tables (session_v2 / session_message / session_part) and v1 tables (session / message / part) side by side,
// as in OpenCode 1.2+. The old JSON store under storage/ is committed as plain files.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

// `node --test` also picks up this file; rewriting the DB while the fixture test reads it would race.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'home', '.local', 'share', 'opencode');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, 'opencode.db');
for (const s of ['', '-wal', '-shm']) fs.rmSync(file + s, { force: true });
const db = new DatabaseSync(file);
db.exec(`
  CREATE TABLE session (id text PRIMARY KEY, project_id text NOT NULL, parent_id text, slug text NOT NULL, directory text NOT NULL,
    title text NOT NULL, version text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL);
  CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
  CREATE TABLE part (id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
  CREATE TABLE session_v2 (id text PRIMARY KEY, project_id text NOT NULL, parent_id text, fork_session_id text, fork_boundary text,
    slug text NOT NULL, directory text NOT NULL, title text, version text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL);
  CREATE TABLE session_message (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL,
    time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
  CREATE TABLE session_part (message_id text NOT NULL, session_id text NOT NULL, ordinal integer NOT NULL, type text NOT NULL,
    call_id text, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL, PRIMARY KEY (message_id, ordinal));
`);
const T = Date.UTC(2026, 3, 10, 10, 0, 0); // 2026-04-10T10:00:00Z
const OLD = Date.UTC(2025, 10, 5, 10, 0, 0);
const s2 = db.prepare('INSERT INTO session_v2 (id, project_id, parent_id, fork_session_id, slug, directory, title, version, time_created, time_updated) VALUES (?,?,?,?,?,?,?,?,?,?)');
const m2 = db.prepare('INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?,?,?,?,?,?,?)');
const p2 = db.prepare('INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?,?,?,?,?,?,?,?)');
const J = JSON.stringify;
const tool = (id, name, input, t) => ({ type: 'tool', id, name, state: { status: 'completed', input }, time: { created: t, completed: t + 500 } });

// ses_a: normal session, subscription reply (cost 0), tools, cache tokens, a synthetic message and a model switch
s2.run('ses_a', 'prj', null, null, 'a', '/Users/me/app', 'Login', '2', T, T + 60e3);
m2.run('msg_a1', 'ses_a', 'user', 1, T, T, J({ text: 'Add a login form', files: [], time: { created: T } }));
m2.run('msg_a2', 'ses_a', 'synthetic', 2, T + 1e3, T + 1e3, J({ text: 'Injected context, not a prompt', time: { created: T + 1e3 } }));
m2.run('msg_a3', 'ses_a', 'model-switched', 3, T + 1e3, T + 1e3, J({ model: { id: 'glm-5.4' }, time: { created: T + 1e3 } }));
m2.run('msg_a4', 'ses_a', 'assistant', 4, T + 2e3, T + 9e3, J({
  agent: 'build', model: { id: 'glm-5.4', providerID: 'zai-coding-plan' }, cost: 0,
  tokens: { input: 100, output: 50, reasoning: 10, cache: { read: 400, write: 20 } }, time: { created: T + 2e3, completed: T + 9e3 },
  content: [{ type: 'reasoning', text: 'plan' }, { type: 'text', text: 'Done, form added.' },
    tool('call_1', 'bash', { command: 'npm test' }, T + 3e3), tool('call_2', 'edit', { filePath: '/Users/me/app/login.tsx', oldString: 'a', newString: 'b\nc' }, T + 4e3)],
}));
// ses_sub: subagent of ses_a — tokens and tools count, its prompt and turn do not
s2.run('ses_sub', 'prj', 'ses_a', null, 'sub', '/Users/me/app', 'Explore', '2', T + 5e3, T + 8e3);
m2.run('msg_s1', 'ses_sub', 'user', 1, T + 5e3, T + 5e3, J({ text: 'Find the auth module', time: { created: T + 5e3 } }));
m2.run('msg_s2', 'ses_sub', 'assistant', 2, T + 6e3, T + 7e3, J({
  model: { id: 'glm-5.3-flash', providerID: 'zai-coding-plan' }, cost: 0, tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: T + 6e3, completed: T + 7e3 }, content: [tool('call_3', 'read', { filePath: '/Users/me/app/auth.ts' }, T + 6500)],
}));
// ses_parts: newer layout, content moved to session_part; real cost logged
s2.run('ses_parts', 'prj', null, null, 'parts', '/Users/me/api', 'Search', '2', T + 3600e3, T + 3700e3);
m2.run('msg_p1', 'ses_parts', 'user', 1, T + 3600e3, T + 3600e3, J({ text: 'Where is the rate limiter?', time: { created: T + 3600e3 } }));
m2.run('msg_p2', 'ses_parts', 'assistant', 2, T + 3601e3, T + 3605e3, J({
  model: { id: 'gpt-5.2-codex', providerID: 'openai' }, cost: 0.02, tokens: { input: 7, output: 3, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: T + 3601e3, completed: T + 3605e3 }, content: [],
}));
p2.run('msg_p2', 'ses_parts', 0, 'text', null, T + 3602e3, T + 3602e3, J({ text: 'In middleware/rate.ts.' }));
p2.run('msg_p2', 'ses_parts', 1, 'tool', 'call_4', T + 3603e3, T + 3603e3, J({ id: 'call_4', name: 'grep', state: { input: { pattern: 'rate' } }, time: { created: T + 3603e3 } }));
// ses_old: last year, dropped
s2.run('ses_old', 'prj', null, null, 'old', '/Users/me/app', 'Old', '2', OLD, OLD);
m2.run('msg_o1', 'ses_old', 'user', 1, OLD, OLD, J({ text: 'Old prompt', time: { created: OLD } }));
m2.run('msg_o2', 'ses_old', 'assistant', 2, OLD + 1e3, OLD + 1e3, J({ model: { id: 'glm-5.4' }, tokens: { input: 9999, output: 9999 }, time: { created: OLD + 1e3 }, content: [] }));

// ses_v1: v1 tables only (OpenCode 1.0/1.1)
const V = T + 86400e3;
db.prepare('INSERT INTO session VALUES (?,?,?,?,?,?,?,?,?)').run('ses_v1', 'prj', null, 'v1', '/Users/me/docs', 'Docs', '1', V, V + 10e3);
const m1 = db.prepare('INSERT INTO message VALUES (?,?,?,?,?)'), p1 = db.prepare('INSERT INTO part VALUES (?,?,?,?,?,?)');
m1.run('msg_v1', 'ses_v1', V, V, J({ role: 'user', time: { created: V } }));
p1.run('prt_v1a', 'msg_v1', 'ses_v1', V, V, J({ type: 'text', text: 'Summarize the docs folder' }));
p1.run('prt_v1b', 'msg_v1', 'ses_v1', V, V, J({ type: 'text', text: '<system-reminder>synthetic</system-reminder>', synthetic: true }));
m1.run('msg_v2', 'ses_v1', V + 1e3, V + 5e3, J({ role: 'assistant', modelID: 'gpt-5.4', providerID: 'openai', cost: 0,
  tokens: { input: 30, output: 20, reasoning: 5, cache: { read: 0, write: 0 } }, time: { created: V + 1e3, completed: V + 5e3 } }));
p1.run('prt_v2a', 'msg_v2', 'ses_v1', V + 2e3, V + 2e3, J({ type: 'text', text: 'The docs cover setup.' }));
p1.run('prt_v2b', 'msg_v2', 'ses_v1', V + 3e3, V + 3e3, J({ type: 'tool', tool: 'webfetch', callID: 'call_5', state: { input: { url: 'https://example.com' }, time: { start: V + 3e3, end: V + 4e3 } } }));
db.close();
console.log('wrote', file);
