// Recreates the synthetic Antigravity home: node test/fixtures/antigravity/make.mjs (SQLite + protobuf, output is committed).
// Layout as written by the Antigravity CLI: ~/.gemini/antigravity-cli/conversation_summaries.db and conversations/<id>.db.
// launcher-homes/ (outside home/, used by test/collector-edge.test.mjs as extra ctx.homes roots): the same layout where
// launchers run `agy` — T3 Code providers/antigravity/<profile>/antigravity-acp/, Orca agy-sessions/<slot>/.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

// `node --test` also picks up this file; rewriting the fixture while the test reads it would race.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);

const HOME = path.join(path.dirname(fileURLToPath(import.meta.url)), 'home');
const CLI = path.join(HOME, '.gemini', 'antigravity-cli');
const LH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'launcher-homes');
fs.rmSync(path.join(HOME, '.gemini'), { recursive: true, force: true });
fs.rmSync(LH, { recursive: true, force: true });
fs.mkdirSync(path.join(CLI, 'conversations'), { recursive: true });
fs.mkdirSync(path.join(HOME, '.gemini', 'antigravity', 'conversations'), { recursive: true });

// --- minimal protobuf writer ---
const varint = n => { const out = []; do { let b = n % 128; n = Math.floor(n / 128); if (n) b |= 128; out.push(b); } while (n); return out; };
const field = (no, v) => typeof v === 'number'
  ? [...varint(no * 8), ...varint(v)]
  : (b => [...varint(no * 8 + 2), ...varint(b.length), ...b])(typeof v === 'string' ? [...Buffer.from(v)] : v);
const msg = (...fs) => fs.flat();
const bytes = a => Uint8Array.from(a);
const stamp = iso => { const ms = Date.parse(iso); return msg(field(1, Math.floor(ms / 1000)), field(2, (ms % 1000) * 1e6)); };
const tokens = t => msg(field(1, t.total), field(2, t.input), field(3, t.output), field(5, t.cache), field(9, t.reasoning), field(10, 7));

function conversation(id, steps, gens, dir = CLI) {
  fs.mkdirSync(path.join(dir, 'conversations'), { recursive: true });
  const db = new DatabaseSync(path.join(dir, 'conversations', id + '.db'));
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB, step_payload BLOB); CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);');
  const ins = db.prepare('INSERT INTO steps (idx, step_type, metadata, step_payload) VALUES (?, ?, ?, ?)');
  steps.forEach((s, i) => ins.run(i, s.type, bytes(s.meta), s.payload ? bytes(s.payload) : null));
  const g = db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)');
  gens.forEach((x, i) => g.run(i, bytes(field(1, msg(field(4, tokens(x.tokens)), field(19, x.model))))));
  db.close();
}
const prompt = (start, text) => ({ type: 14, meta: msg(field(1, stamp(start))), payload: field(19, field(2, text)) });
const reply = (start, end, t, text) => ({ type: 15, meta: msg(field(1, stamp(start)), field(8, stamp(end)), field(9, tokens(t))), payload: field(20, field(1, text)) });
const tool = (start, name, args) => ({ type: 132, meta: msg(field(1, stamp(start)), field(4, msg(field(2, name), field(3, JSON.stringify(args))))) });

const T1 = { total: 1300, input: 200, output: 50, cache: 1000, reasoning: 20 };
const T2 = { total: 1500, input: 100, output: 30, cache: 1300, reasoning: 0 };
const TS = { total: 400, input: 300, output: 40, cache: 0, reasoning: 5 };
// An ACP client (bb, T3 Code) puts <system_instructions> in front of the first message: only the rest is the prompt;
// a message that is nothing but the wrapper is not a prompt.
const SYS = '<system_instructions>\nYou run inside a launcher. Be brief.\n</system_instructions>';
conversation('conv-main', [
  prompt('2026-06-10T10:00:00Z', SYS + '\n\nAdd a dark mode toggle'),
  reply('2026-06-10T10:00:01Z', '2026-06-10T10:00:04Z', T1, ''),
  tool('2026-06-10T10:00:05Z', 'run_command', { CommandLine: 'git commit -am "dark mode"' }),
  tool('2026-06-10T10:00:06Z', 'replace_file_content', { TargetFile: '/Users/alice/app/theme.css', ReplacementContent: 'a\nb' }),
  tool('2026-06-10T10:00:07Z', 'call_mcp_tool', { ServerName: 'github', ToolName: 'create_pr' }),
  { type: 8, meta: msg(field(1, stamp('2026-06-10T10:00:08Z'))) }, // other step: activity only
  reply('2026-06-10T10:00:09Z', '2026-06-10T10:00:12Z', T2, 'Dark mode is in.'),
  prompt('2026-06-10T10:00:13Z', SYS),
], [{ tokens: T1, model: 'gemini-4-neon' }, { tokens: T2, model: 'gemini-4-neon' }]);
conversation('conv-sub', [
  prompt('2026-06-10T10:00:02Z', 'Find theme files'),
  tool('2026-06-10T10:00:02Z', 'view_file', { AbsolutePath: '/Users/alice/app/theme.css' }),
  reply('2026-06-10T10:00:03Z', '2026-06-10T10:00:03Z', TS, 'Found theme.css'),
], [{ tokens: TS, model: 'gemini-3.8-flash' }]);
conversation('conv-old', [
  prompt('2025-06-10T10:00:00Z', 'old'),
  reply('2025-06-10T10:00:01Z', '2025-06-10T10:00:02Z', T1, 'old'),
], [{ tokens: T1, model: 'gemini-4-neon' }]);

const sdb = new DatabaseSync(path.join(CLI, 'conversation_summaries.db'));
sdb.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT, last_modified_time TEXT, step_count INTEGER, parent_conversation_id TEXT)');
const si = sdb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)');
si.run('conv-main', '["file:///Users/alice/app"]', '2026-06-10 10:00:12', 7, null);
si.run('conv-sub', '["file:///Users/alice/app"]', '2026-06-10 10:00:03', 3, 'conv-main');
si.run('conv-old', '["file:///Users/alice/app"]', '2025-06-10 10:00:02', 2, null);
// the IDE conversation's date comes from here (file mtimes do not survive git)
si.run('ide-conv', '["file:///Users/alice/app"]', '2026-07-01 12:00:00', 12, null);
si.run('conv-empty', '["file:///Users/alice/app"]', '2026-06-11 09:00:00', 0, null);
sdb.close();

// launcher layouts: one conversation each, with its own conversation_summaries.db next to conversations/
const TL = { total: 600, input: 500, output: 100, cache: 0, reasoning: 0 };
for (const [dir, id, text] of [
  [path.join(LH, 't3', 'providers', 'antigravity', 'prof1', 'antigravity-acp'), 'conv-t3', 'Rename the config loader'],
  [path.join(LH, 'orca', 'agy-sessions', 'slot-a'), 'conv-orca', 'Explain the build script'],
]) {
  conversation(id, [prompt('2026-08-01T09:00:00Z', SYS + '\n' + text), reply('2026-08-01T09:00:01Z', '2026-08-01T09:00:05Z', TL, 'Done.')],
    [{ tokens: TL, model: 'gemini-4-neon' }], dir);
  const s = new DatabaseSync(path.join(dir, 'conversation_summaries.db'));
  s.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT, last_modified_time TEXT, step_count INTEGER, parent_conversation_id TEXT)');
  s.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)').run(id, '["file:///Users/alice/tool"]', '2026-08-01 09:00:05', 2, null);
  s.close();
}
// IDE conversation: encrypted protobuf, only the date counts (a session without prompts or tokens)
const pb = path.join(HOME, '.gemini', 'antigravity', 'conversations', 'ide-conv.pb');
fs.writeFileSync(pb, Buffer.from([0x0a, 0x03, 0x01, 0x02, 0x03]));
fs.utimesSync(pb, new Date('2026-07-01T12:00:00Z'), new Date('2026-07-01T12:00:00Z'));
