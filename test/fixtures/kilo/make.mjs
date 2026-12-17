// Recreates the synthetic Kilo Code home: node test/fixtures/kilo/make.mjs
//  - ~/.local/share/kilo/kilo.db (Kilo 7: CLI + extension, OpenCode-style tables)
//  - classic extension tasks: Library/Application Support/Code/User/globalStorage/kilocode.kilo-code/tasks/<id>/
//  - old Kilo CLI tasks: ~/.kilocode/cli/global/tasks/<id>/
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

if (process.env.NODE_TEST_CONTEXT) process.exit(0);

const home = path.join(path.dirname(fileURLToPath(import.meta.url)), 'home');
fs.rmSync(home, { recursive: true, force: true });
const w = (p, v) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v, null, 1)); };
const J = JSON.stringify;

// ---------- kilo.db ----------
const dbFile = path.join(home, '.local', 'share', 'kilo', 'kilo.db');
fs.mkdirSync(path.dirname(dbFile), { recursive: true });
const db = new DatabaseSync(dbFile);
db.exec(`
CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, workspace_id TEXT, parent_id TEXT, slug TEXT NOT NULL, directory TEXT NOT NULL, path TEXT,
  title TEXT NOT NULL, version TEXT NOT NULL, share_url TEXT, metadata TEXT, cost REAL NOT NULL DEFAULT 0,
  tokens_input INTEGER NOT NULL DEFAULT 0, tokens_output INTEGER NOT NULL DEFAULT 0, tokens_reasoning INTEGER NOT NULL DEFAULT 0,
  tokens_cache_read INTEGER NOT NULL DEFAULT 0, tokens_cache_write INTEGER NOT NULL DEFAULT 0, agent TEXT, model TEXT,
  time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, time_compacting INTEGER, time_archived INTEGER);
CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
INSERT INTO project VALUES ('proj_1', '/Users/alice/proj-a', 0, 0);`);
const S = db.prepare('INSERT INTO session (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated, time_archived) VALUES (?,?,?,?,?,?,?,?,?,?)');
const M = db.prepare('INSERT INTO message VALUES (?,?,?,?,?)');
let pn = 0;
const P = (mid, sid, ts, data) => db.prepare('INSERT INTO part VALUES (?,?,?,?,?,?)').run(`prt_${String(++pn).padStart(4, '0')}`, mid, sid, ts, ts, J(data));
const user = (id, sid, ts, extra = {}) => M.run(id, sid, ts, ts, J({ role: 'user', time: { created: ts }, agent: 'code', model: { providerID: 'kilo', modelID: 'anthropic/claude-sonnet-5-5' }, ...extra }));
const asst = (id, sid, ts, model, tokens, extra = {}) => M.run(id, sid, ts, ts, J({ role: 'assistant', time: { created: ts, completed: ts + 5000 }, modelID: model, providerID: 'kilo', mode: 'code', agent: 'code',
  path: { cwd: '/Users/alice/proj-a', root: '/Users/alice/proj-a' }, cost: 0.01, tokens, ...extra }));
const tok = (input, output, reasoning, read, write) => ({ input, output, reasoning, cache: { read, write } });
const T = Date.UTC(2026, 2, 1, 10);

// ses_main: 2 prompts (+1 synthetic part), 3 replies (one with two steps, one aborted), bash + task tools
S.run('ses_main', 'proj_1', null, 'main', '/Users/alice/proj-a', 'Add a health endpoint', '7.9.1', T, T + 70000, null);
user('msg_u1', 'ses_main', T);
P('msg_u1', 'ses_main', T, { type: 'text', text: 'Add a health endpoint' });
P('msg_u1', 'ses_main', T, { type: 'text', text: '<system-reminder>plan mode</system-reminder>', synthetic: true });
asst('msg_a1', 'ses_main', T + 1000, 'anthropic/claude-sonnet-5-5', tok(300, 20, 0, 5500, 0)); // message tokens = last step only
P('msg_a1', 'ses_main', T + 1100, { type: 'text', text: 'Let me look.' });
P('msg_a1', 'ses_main', T + 1200, { type: 'tool', callID: 'c1', tool: 'bash', state: { status: 'completed', input: { command: 'ls src' }, time: { start: T + 1300, end: T + 1900 } } });
P('msg_a1', 'ses_main', T + 2000, { type: 'step-finish', reason: 'tool-calls', cost: 0.02, tokens: tok(1200, 150, 30, 5000, 800), time: { start: T + 1000, end: T + 2000 } });
P('msg_a1', 'ses_main', T + 2100, { type: 'tool', callID: 'c2', tool: 'task', state: { status: 'completed', input: { description: 'search', subagent_type: 'explore', prompt: 'find TODOs' }, time: { start: T + 2100, end: T + 9000 } } });
P('msg_a1', 'ses_main', T + 9500, { type: 'step-finish', reason: 'tool-calls', cost: 0.01, tokens: tok(300, 20, 0, 5500, 0), time: { start: T + 9000, end: T + 9500 } });
asst('msg_a2', 'ses_main', T + 10000, 'anthropic/claude-sonnet-5-5', tok(400, 50, 0, 6000, 0));
P('msg_a2', 'ses_main', T + 10100, { type: 'text', text: 'Done.' });
P('msg_a2', 'ses_main', T + 12000, { type: 'step-finish', reason: 'stop', cost: 0.01, tokens: tok(400, 50, 0, 6000, 0) });
user('msg_u2', 'ses_main', T + 60000);
P('msg_u2', 'ses_main', T + 60000, { type: 'text', text: 'Now refactor everything' });
asst('msg_a3', 'ses_main', T + 61000, 'anthropic/claude-sonnet-5-5', tok(0, 0, 0, 0, 0), { error: { name: 'MessageAbortedError', data: { message: 'aborted' } } });

// ses_sub: subagent of ses_main — tokens and tools count, its prompt and reply do not
S.run('ses_sub', 'proj_1', 'ses_main', 'sub', '/Users/alice/proj-a', 'Explore (@explore subagent)', '7.9.1', T + 2100, T + 9000, null);
user('msg_s1', 'ses_sub', T + 2200);
P('msg_s1', 'ses_sub', T + 2200, { type: 'text', text: 'find TODOs' });
asst('msg_s2', 'ses_sub', T + 3000, 'anthropic/claude-haiku-5-5', tok(300, 40, 0, 0, 0));
P('msg_s2', 'ses_sub', T + 3100, { type: 'tool', callID: 'c3', tool: 'read', state: { status: 'completed', input: { filePath: '/Users/alice/proj-a/src/main.ts' }, time: { start: T + 3100, end: T + 3200 } } });
P('msg_s2', 'ses_sub', T + 4000, { type: 'step-finish', reason: 'stop', cost: 0.001, tokens: tok(300, 40, 0, 0, 0) });

// ses_fork: a fork (archived later) — the copied message from before the fork is skipped; editor context → vscode
const F = T + 100000;
S.run('ses_fork', 'proj_1', null, 'fork', '/Users/alice/proj-a', 'Add a health endpoint (fork #1)', '7.9.1', F, F + 5000, F + 9000);
user('msg_f0', 'ses_fork', T); P('msg_f0', 'ses_fork', T, { type: 'text', text: 'Add a health endpoint' });
user('msg_f1', 'ses_fork', F + 500, { editorContext: { activeFile: 'src/main.ts' } }); P('msg_f1', 'ses_fork', F + 500, { type: 'text', text: 'Continue in the fork' });
asst('msg_f2', 'ses_fork', F + 1000, 'gpt-5.4', tok(100, 10, 0, 0, 0));
P('msg_f2', 'ses_fork', F + 1500, { type: 'step-finish', reason: 'stop', cost: 0, tokens: tok(100, 10, 0, 0, 0) });

// An old classic task imported by Kilo 7 (model "legacy"): the original task is still on disk → skipped here
const mig = `ses_migrated_${createHash('sha1').update('kl-0001').digest('hex').slice(0, 26)}`;
const L = Date.UTC(2026, 0, 15, 9);
S.run(mig, 'proj_1', null, 'kl-0001', '/Users/alice/proj-a', 'Fix the bug', 'v2', L + 3000, L + 3000, null);
M.run('msg_m1', mig, L, L, J({ role: 'user', time: { created: L }, agent: 'user', model: { providerID: 'legacy', modelID: 'legacy' } }));
P('msg_m1', mig, L, { type: 'text', text: '<task>\nFix the bug\n</task>' });
M.run('msg_m2', mig, L, L, J({ role: 'assistant', time: { created: L, completed: L }, modelID: 'legacy', providerID: 'legacy', tokens: tok(0, 0, 0, 0, 0) }));

// A session from 2025: outside the year
const O = Date.UTC(2025, 6, 1, 10);
S.run('ses_old', 'proj_1', null, 'old', '/Users/alice/proj-a', 'Old', '7.0.0', O, O, null);
user('msg_o1', 'ses_old', O); P('msg_o1', 'ses_old', O, { type: 'text', text: 'Old prompt' });
asst('msg_o2', 'ses_old', O + 1000, 'gpt-5.4', tok(999, 99, 0, 0, 0));
P('msg_o2', 'ses_old', O + 1500, { type: 'step-finish', reason: 'stop', cost: 0, tokens: tok(999, 99, 0, 0, 0) });
db.close();

// ---------- classic tasks (Roo format: tokensIn includes the cache) ----------
const env = model => `<environment_details>\n# Current Mode\n<slug>code</slug>\n<model>${model}</model>\n</environment_details>`;
function task(root, id, t0, prompt, req, model, extraUi = []) {
  const d = path.join(root, 'tasks', id);
  w(path.join(d, 'ui_messages.json'), [
    { ts: t0, type: 'say', say: 'text', text: prompt },
    { ts: t0 + 1000, type: 'say', say: 'api_req_started', text: J(req) },
    ...extraUi,
    { ts: t0 + 3000, type: 'say', say: 'completion_result', text: 'ok' },
  ]);
  w(path.join(d, 'api_conversation_history.json'), [{ role: 'user', content: [{ type: 'text', text: `<task>\n${prompt}\n</task>` }, { type: 'text', text: env(model) }], ts: t0 }]);
  w(path.join(d, 'history_item.json'), { id, number: 1, ts: t0 + 3000, task: prompt, tokensIn: req.tokensIn, tokensOut: req.tokensOut, totalCost: 0.004, workspace: '/Users/alice/proj-a' });
}
const ext = path.join(home, 'Library', 'Application Support', 'Code', 'User', 'globalStorage', 'kilocode.kilo-code');
task(ext, 'kl-0001', L, 'Fix the bug', { apiProtocol: 'openai', tokensIn: 3000, tokensOut: 100, cacheWrites: 0, cacheReads: 2000, cost: 0.004 }, 'claude-sonnet-5-5',
  [{ ts: L + 2000, type: 'say', say: 'command', text: 'npm test' }]);
w(path.join(ext, 'tasks', '_index.json'), { version: 1, updatedAt: L, entries: [] });
task(path.join(home, '.kilocode', 'cli', 'global'), 'kc-0002', Date.UTC(2026, 0, 20, 9), 'Write a README', { apiProtocol: 'anthropic', tokensIn: 500, tokensOut: 20, cacheWrites: 0, cacheReads: 0, cost: 0.001 }, 'gpt-5.4');
console.log('ok', home);
