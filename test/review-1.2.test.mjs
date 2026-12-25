process.env.TZ = 'Europe/Berlin';
// Review findings of 1.2.0: profiles of Claude Code, dictionaries keyed by names, voice across pages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Builder } from '../scripts/lib/agg.mjs';
import { buildData, mergeResults } from '../scripts/lib/build.mjs';
import { makeContext, runCollector, summarizePart } from '../scripts/lib/ctx.mjs';
import { Split, Via } from '../scripts/lib/via.mjs';
import { scanChatExport } from '../scripts/lib/chat-export.mjs';

const at = (day, hour = 10) => new Date(2026, 0, day, hour).getTime();
const jsonl = rows => rows.map(r => JSON.stringify(r)).join('\n') + '\n';

// files: path → text; `.claude` is the first root, `second/.claude` one a launcher reports
async function run(id, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-12-')); let n = 0;
  try {
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
      fs.utimesSync(path.join(dir, file), 1.79e9, 1.79e9 + n++); // saved one after another
    }
    const { ctx } = await makeContext({ year: 2026, home: dir, env: {}, platform: 'darwin', log: () => {}, launchers: [] });
    ctx.via = new Via([{ id: 'orca', label: 'Orca', data: { agentHomes: { claude: [path.join(dir, 'second', '.claude')] } } }]);
    const homes = ctx.homes;
    ctx.homes = (a, d) => [...homes(a, d), ...ctx.paths.existing(ctx.via.homes(a))];
    return (await runCollector(id, ctx)).res;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const reply = (sid, day, id, tools = 0) => ({ type: 'assistant', sessionId: sid, cwd: '/p', entrypoint: 'cli', timestamp: new Date(at(day)).toISOString(), uuid: sid + id,
  message: { id, model: 'claude-sonnet-5-5', role: 'assistant', usage: { input_tokens: 10 }, content: Array.from({ length: tools }, (_, i) => ({ type: 'tool_use', id: id + i, name: 'Bash', input: {} })) } });
const cache = (date, toolCallCount, tokens) => JSON.stringify({ dailyActivity: [{ date, messageCount: 2, sessionCount: 1, toolCallCount }],
  dailyModelTokens: [{ date, tokensByModel: { 'claude-sonnet-5-5': tokens } }], modelUsage: { 'claude-sonnet-5-5': { inputTokens: tokens } } });
const log = sid => `.claude/projects/-p/${sid}.jsonl`, second = sid => `second/.claude/projects/-p/${sid}.jsonl`;

test('each profile picks the source of its own day, then the profiles add up', async () => {
  const res = await run('claude', {
    [log('a')]: jsonl([reply('a', 5, 'm1', 2)]), '.claude/stats-cache.json': cache('2026-01-05', 2, 90), // complete
    [second('b')]: jsonl([reply('b', 5, 'm2', 1)]), 'second/.claude/stats-cache.json': cache('2026-01-05', 4, 600), // 3 calls lost
  });
  const d = buildData(res.parts.direct, { year: 2026 });
  assert.deepEqual(d.totals.tokens, { low: 210, high: 310 }); // the first profile's 10 and 600 / 3 … / 2 of the second
  assert.equal(res.coverage.logsFrom, '2026-01-06', 'the latest of the profiles');
});

test('a copy of a profile that went on is still the same profile', async () => {
  const res = await run('claude', {
    [log('a')]: jsonl([reply('a', 5, 'm1', 1)]), '.claude/stats-cache.json': cache('2026-01-05', 1, 90),
    [second('a')]: jsonl([reply('a', 5, 'm1', 1), reply('a', 5, 'm2', 1)]), // the bigger copy of the session
  });
  assert.deepEqual([res.parts.direct.A.recorded, summarizePart(res.parts.direct).tokens.input], [{}, 20]);
});

test('a fork in another root is deduplicated by reply id', async () => {
  const res = await run('claude', { [log('a')]: jsonl([reply('a', 5, 'm1')]), [second('b')]: jsonl([reply('b', 5, 'm1')]) });
  assert.equal(summarizePart(res.parts.direct).tokens.input, 10);
});

test('projects, skills, commands and models may be called "constructor"', () => {
  const parts = ['one', 'two'].map(id => {
    const b = new Builder(2026), s = b.session({ id, project: 'constructor' });
    s.prompt(at(5), '/constructor go'); s.prompt(at(5), '$constructor'); s.tool(at(5), 'Skill', { skill: '__proto__' });
    s.usage(at(5), 'constructor', { input: 5 }); s.end();
    return b.result();
  });
  const d = buildData(mergeResults(parts), { year: 2026 });
  assert.deepEqual([d.projects[0].name, d.projects[0].sessions, d.slash, d.totals.tokens.low, d.models[0].name],
    ['constructor', 2, [{ name: 'constructor', count: 2 }], 10, 'constructor']);
  assert.deepEqual(d.skills.map(x => [x.name, x.count]).sort(), [['__proto__', 2], ['constructor', 2]]);
});

test('a part with nothing but tool calls is kept', () => {
  const split = new Split({ year: 2026 });
  split.session({ id: 'x', entry: 'exec' }).tool(at(5), 'Bash');
  assert.equal(split.result().direct.A.tools.Bash, 1);
});

test('Codex voice: a conversation that runs over two pages of a session is one request', async () => {
  const rec = (ordinal, second, type, payload) => ({ timestamp: new Date(at(5) + second * 1000).toISOString(), ordinal, type, payload });
  const meta = (ordinal, extra) => rec(ordinal, 0, 'session_meta', { id: 'v', cwd: '/p', originator: 'Codex Desktop', source: 'vscode', history_mode: 'paginated', ...extra });
  const said = (ordinal, second, text) => rec(ordinal, second, 'realtime_item', { type: 'transcript_segment', role: 'user', text, realtime_session_id: 'r1' });
  const dir = '.codex/sessions/2026/01/05/';
  const res = await run('codex', {
    [dir + 'rollout-2026-01-05T10-00-00-v.jsonl']: jsonl([meta(0), said(1, 1, 'one'), said(2, 2, 'two')]),
    [dir + 'rollout-2026-01-05T11-00-00-v_2.jsonl']: jsonl([meta(3, { history_base: { thread_id: 'v', end_ordinal_exclusive: 3 } }), said(4, 3, 'three')]),
  });
  assert.deepEqual([res.parts.direct.A.prompts, res.parts.direct.A.promptWords], [1, 3]);
});

test('copies of a profile are one record of a day: the latest snapshot, not their sum', async () => {
  const snapshot = (messageCount, tokens) => JSON.stringify({ dailyActivity: [{ date: '2026-01-05', messageCount, sessionCount: 1, toolCallCount: 9 }],
    dailyModelTokens: [{ date: '2026-01-05', tokensByModel: { 'claude-sonnet-5-5': tokens } }], modelUsage: {} });
  const res = await run('claude', {
    [second('a')]: jsonl([reply('a', 5, 'm1', 1)]), 'second/.claude/stats-cache.json': snapshot(4, 600),
    [log('a')]: jsonl([reply('a', 5, 'm1', 1)]), '.claude/stats-cache.json': snapshot(4, 900), // saved later, read first
  });
  assert.deepEqual(res.parts.direct.A.recorded['2026-01-05']['claude-sonnet-5-5'].tokens, [300, 450]);
});

test('spend per day counts only days with a positive cost', () => {
  const b = new Builder(2026), s = b.session({ id: 's' });
  s.usage(at(5), 'claude-sonnet-5-5', { input: 1, usd: 100 });
  s.usage(at(6), 'no-such-model', { input: 1000 });
  assert.equal(buildData(b.result(), { year: 2026 }).value.perActiveDay, 100);
});

test('commits and pushes are the git subcommand, not a word further down the line', () => {
  const count = command => { const b = new Builder(2026); b.session({ id: 's' }).tool(at(5), 'Bash', { command }); return [b.A.gitCommits, b.A.gitPushes]; };
  for (const c of ['git commit -m x', 'git -C /repo commit', 'git -c user.name="A B" --no-pager commit', 'git --git-dir=.git commit', 'git add . && git commit']) assert.deepEqual(count(c), [1, 0], c);
  assert.deepEqual(count('git -C "my repo" push origin main'), [0, 1]);
  for (const c of ['git log --grep=commit', 'git log --oneline | grep commit', 'git commit-tree abc', 'git show commit', 'git stash list # push later']) assert.deepEqual(count(c), [0, 0], c);
});

test('bb: a thread an automation started gives no prompts or hours, in the agent logs and in bb.db', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-12-bb-'));
  try {
    fs.cpSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'bb', 'home'), dir, { recursive: true });
    const db = new DatabaseSync(path.join(dir, '.bb', 'bb.db'));
    db.exec("update threads set origin_plugin_id = 'automations' where parent_thread_id is null");
    db.close();
    const { ctx, launchers } = await makeContext({ year: 2026, home: dir, env: {}, platform: 'darwin', log: () => {}, launchers: ['bb'] });
    const logs = (await runCollector('claude', ctx)).res.parts;
    const own = (await launchers[0].mod.collect({ ...ctx, foundSessionIds: new Set() })).agents.map(a => a.parts.bb);
    for (const part of [logs.bb, ...own]) assert.deepEqual([part.A.prompts, part.A.sessions.length, summarizePart(part).activeMinutes], [0, 0, 0]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hours of a project include its sessions without a request', () => {
  const b = new Builder(2026), one = b.session({ id: 'a', project: 'p' }), two = b.session({ id: 'b', project: 'p' });
  one.prompt(at(5), 'go'); one.event(at(5) + 9 * 60000); one.end();
  two.event(at(6)); two.event(at(6) + 9 * 60000); two.end();
  const p = buildData(b.result(), { year: 2026 }).projects[0];
  assert.deepEqual([p.hours, p.sessions], [0.3, 2]);
});

test('claude.ai export: a conversation without a message of the person leaves no time behind', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-12-chat-'));
  try {
    const msg = (sender, minute) => ({ sender, text: 'hello', created_at: new Date(at(5) + minute * 60000).toISOString() });
    fs.writeFileSync(path.join(dir, 'conversations.json'), JSON.stringify([{ chat_messages: [msg('assistant', 0), msg('assistant', 5)] }]));
    const { agg, minuteMap, chat } = scanChatExport(path.join(dir, 'conversations.json'), 2026);
    assert.deepEqual([chat.conversations, agg.sessions.length, minuteMap.some(Boolean), Object.keys(agg.usage)], [0, 0, false, []]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
