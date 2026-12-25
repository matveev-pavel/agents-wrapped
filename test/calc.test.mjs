process.env.TZ = 'Europe/Berlin';
// The rules of the calculation, one test each.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Builder } from '../scripts/lib/agg.mjs';
import { buildData, dropRecorded, mergeAgg, mergeResults } from '../scripts/lib/build.mjs';
import { newAgg } from '../scripts/lib/common.mjs';
import { makeContext, runCollector, summarizePart } from '../scripts/lib/ctx.mjs';
import { requestCost } from '../scripts/lib/prices.mjs';
import { Split } from '../scripts/lib/via.mjs';
import { statsDays } from '../scripts/collectors/claude.mjs';

const at = (day, hour = 10, minute = 0) => new Date(2026, 0, day, hour, minute).getTime();
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≠ ${b}`);
const jsonl = rows => rows.map(r => JSON.stringify(r)).join('\n') + '\n';

async function home(files, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-calc-'));
  try {
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    }
    const { ctx } = await makeContext({ year: 2026, home: dir, env: {}, platform: 'darwin', log: () => {}, launchers: [] });
    return await run(async id => (await runCollector(id, ctx)).res);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// ---------- prices ----------
test('an hour-long cache write costs its own price', () => {
  near(requestCost('claude-opus-5-6', { cacheWrite: 1e6 }), 5);
  near(requestCost('claude-opus-5-6', { cacheWrite: 1e6, cacheWrite1h: 1e6 }), 8);
  near(requestCost('claude-sonnet-5-6', { input: 1e6, output: 1e6, cacheRead: 1e6 }), 12.1);
});

test('a request with a long prompt is billed whole at the long rates; totals of many requests are not', () => {
  const u = { input: 100_000, output: 1e6, cacheRead: 200_000 };
  near(requestCost('gpt-6.2-sol', { ...u, context: 300_000 }), (100_000 * 4 + 1e6 * 15 + 200_000 * 0.2) / 1e6);
  near(requestCost('gpt-6.2-sol', { ...u, context: 272_000 }), (100_000 * 2 + 1e6 * 10 + 200_000 * 0.1) / 1e6);
  near(requestCost('gpt-6.2-sol', u), (100_000 * 2 + 1e6 * 10 + 200_000 * 0.1) / 1e6);
  near(requestCost('claude-haiku-5-5', { input: 100_001, context: 100_001 }), 100_001 * 0.5 / 1e6);
  near(requestCost('grok-4.7-build', { input: 200_000, context: 200_000 }), 0.8);
  assert.equal(requestCost('no-such-model', { input: 1 }), null);
});

// ---------- the journal ----------
test('every usage is priced when read and lands in the journal by day and model', () => {
  const b = new Builder(2026), s = b.session({ id: 's' });
  s.usage(at(5), 'claude-sonnet-5-5', { input: 1000, cacheWrite: 1000, cacheWrite1h: 1000 });
  s.usage(at(5, 11), 'claude-sonnet-5-5', { input: 1000, usd: 7 }); // the tool's own cost wins
  s.usage(at(6), 'who-knows', { output: 5 });
  near(b.A.usage['2026-01-05']['claude-sonnet-5-5'].usd, 0.006 + 7);
  assert.deepEqual([b.A.usage['2026-01-06']['who-knows'].unpriced, b.A.usage['2026-01-06']['who-knows'].usd], [5, 0]);
});

test('mergeAgg adds numbers at any depth and lists of numbers item by item', () => {
  const a = newAgg();
  const one = { recorded: { d: { m: { tokens: [1, 2], usd: [3, 4] } } }, days: { d: { prompts: 1, sessions: 2 } }, sessions: [1], firstPrompt: { ts: 5 }, longestPrompt: { words: 3 } };
  mergeAgg(a, structuredClone(one));
  mergeAgg(a, { ...structuredClone(one), firstPrompt: { ts: 1 }, longestPrompt: { words: 1 }, days: { d: { prompts: 1, sessions: 1, stats: true } } });
  assert.deepEqual([a.recorded.d.m, a.days.d, a.sessions, a.firstPrompt, a.longestPrompt],
    [{ tokens: [2, 4], usd: [6, 8] }, { prompts: 2, sessions: 3, stats: true }, [1, 1], { ts: 1 }, { words: 3 }]);
});

test('a day taken from statistics has no other source: its journal is dropped from every part of the agent', () => {
  const parts = ['direct', 'bb'].map(() => { const b = new Builder(2026); b.session({ id: 's' }).usage(at(5), 'claude-sonnet-5-5', { input: 10 }); return b.result(); });
  parts[0].A.recorded['2026-01-05'] = { 'claude-sonnet-5-5': { tokens: [100, 150], usd: [1, 1.5] } };
  dropRecorded(parts);
  const d = buildData(mergeResults(parts), { year: 2026 });
  assert.deepEqual([d.totals.tokens, d.value.usd], [{ low: 100, high: 150 }, { low: 1, high: 2 }]);
  assert.equal(d.models[0].share, 1); assert.equal(d.modelsBy, 'tokens');
});

test('spend per day and Top N % come from the days with complete logs only', () => {
  const b = new Builder(2026), s = b.session({ id: 's' });
  s.usage(at(5), 'claude-sonnet-5-5', { input: 1, usd: 1000 });
  s.usage(at(40), 'claude-sonnet-5-5', { input: 1, usd: 30 });
  const d = buildData(b.result(), { year: 2026, benchmark: true, logsFrom: '2026-02-01' });
  assert.deepEqual([d.value.perActiveDay, d.value.topPct, d.value.topFrom], [30, 10, '2026-02-01']);
  assert.deepEqual(d.partialMonths.slice(0, 3), [true, false, false]);
});

// ---------- Claude Code: full and incomplete days ----------
const PROJ = '.claude/projects/-p/';
const reply = (day, id, tools = 0, usage = { input_tokens: 10 }) => ({ type: 'assistant', sessionId: 's1', cwd: '/p', entrypoint: 'cli', timestamp: new Date(at(day)).toISOString(), uuid: id,
  message: { id, model: 'claude-sonnet-5-5', role: 'assistant', usage, content: Array.from({ length: tools }, (_, i) => ({ type: 'tool_use', id: id + i, name: 'Bash', input: {} })) } });
const cache = (days, tokens = 600) => JSON.stringify({ dailyActivity: days.map(([date, toolCallCount]) => ({ date, messageCount: 2, sessionCount: 1, toolCallCount })),
  dailyModelTokens: days.map(([date]) => ({ date, tokensByModel: { 'claude-sonnet-5-5': tokens } })), modelUsage: { 'claude-sonnet-5-5': { inputTokens: 1000 } } });

test('a day is complete when the transcripts hold as many tool calls as /stats; else it comes from /stats alone', async () => {
  await home({
    [PROJ + 's1.jsonl']: jsonl([reply(5, 'a', 2), reply(6, 'b', 1)]),
    '.claude/stats-cache.json': cache([['2026-01-05', 2], ['2026-01-06', 3], ['2026-01-07', 0]]),
  }, async run => {
    const res = await run('claude'), A = res.parts.direct.A;
    assert.deepEqual(Object.keys(A.recorded).sort(), ['2026-01-06', '2026-01-07'], 'fewer tool calls, or nothing at all');
    assert.deepEqual(A.recorded['2026-01-06']['claude-sonnet-5-5'].tokens, [200, 300], 'before 2.1.354: recorded / 3 … / 2');
    assert.equal(res.coverage.logsFrom, '2026-01-08');
    assert.equal(A.days['2026-01-07'].stats, true);
    dropRecorded([res.parts.direct]);
    const d = buildData(res.parts.direct, { year: 2026 });
    assert.deepEqual(d.totals.tokens, { low: 410, high: 610 }); // the complete day's 10 and two recorded days
    assert.equal(d.totals.activeDays, 2, 'a day from statistics is active: nobody knows whether a person was there');
  });
});

test('statistics of days after Claude Code 2.1.354 are taken as they are', async () => {
  const day = '2026-12-22';
  await home({ '.claude/stats-cache.json': cache([[day, 1]]) }, async run => {
    assert.deepEqual((await run('claude')).parts.direct.A.recorded[day]['claude-sonnet-5-5'].tokens, [600, 600]);
  });
});

test('a session of history.jsonl without a transcript makes its day incomplete, a command alone does not', async () => {
  const line = (day, display, sessionId) => ({ display, timestamp: at(day, 12), project: '/p', sessionId });
  await home({
    [PROJ + 's1.jsonl']: jsonl([reply(5, 'a')]),
    '.claude/history.jsonl': jsonl([line(3, 'deleted session', 'gone'), line(9, '/mcp', 'never-logged')]),
  }, async run => {
    const res = await run('claude');
    assert.equal(res.coverage.logsFrom, '2026-01-04');
    assert.equal(summarizePart(res.parts.direct).prompts, 1);
  });
});

test('statsDays spreads tokens without a date over the days without one, by messages', () => {
  const days = statsDays({ dailyActivity: [{ date: '2026-01-01', messageCount: 1, toolCallCount: 4 }, { date: '2026-01-02', messageCount: 3 }, { date: '2026-01-03', messageCount: 9 }],
    dailyModelTokens: [{ date: '2026-01-03', tokensByModel: { m: 100 } }], modelUsage: { m: { inputTokens: 500 } } }, 2026);
  assert.deepEqual([days['2026-01-01'], days['2026-01-02'].tokens, days['2026-01-03'].tokens], [{ toolCalls: 4, messages: 1, tokens: { m: 100 } }, { m: 300 }, { m: 100 }]);
});

// ---------- who started it ----------
test('a direct run by a script behaves as a sub-session; the same entry inside a launcher does not', () => {
  const split = new Split({ year: 2026 });
  for (const entry of ['exec', 'sdk', 'automation', 'scheduled']) assert.equal(split.classify({ id: 'x', entry }).child, true, entry);
  for (const entry of ['cli', 'desktop', 'acp']) assert.equal(split.classify({ id: 'x', entry }).child, false, entry);
  assert.equal(split.classify({ id: 'x', entry: 'sdk', via: 'bb', child: false }).child, false);
  const s = split.session({ id: 'x', entry: 'exec' });
  s.prompt(at(5), 'fix it'); s.usage(at(5), 'gpt-6.2-sol', { input: 5 }); s.tool(at(5), 'Bash'); s.end();
  const got = summarizePart(split.result().direct);
  assert.deepEqual([got.sessions, got.prompts, got.tokens.input, got.tools.Bash], [0, 0, 5, 1]);
});

test('Codex driven by another agent or the SDK is a script', async () => {
  const meta = originator => jsonl([
    { timestamp: '2026-01-05T10:00:00Z', type: 'session_meta', payload: { id: 'c', cwd: '/p', originator, source: 'vscode' } },
    { timestamp: '2026-01-05T10:00:01Z', type: 'event_msg', payload: { type: 'user_message', message: 'do it' } },
    { timestamp: '2026-01-05T10:00:02Z', type: 'event_msg', payload: { type: 'agent_message', message: 'done' } },
  ]);
  for (const [originator, prompts] of [['Claude Code', 0], ['Codex Desktop', 1]]) {
    await home({ '.codex/sessions/2026/01/05/rollout-2026-01-05T10-00-00-c.jsonl': meta(originator) }, async run => {
      assert.equal((await run('codex')).parts.direct?.A.prompts || 0, prompts, originator);
    });
  }
});

// ---------- requests ----------
test('commands of the app and shell lines are not requests; commands with a task are', () => {
  const b = new Builder(2026), s = b.session({ id: 's' });
  for (const [i, t] of ['/clear', '/model opus', '/exit', '!ls -la', '/mcp', '/goal ship it', '/loop 5m check', '/btw why', '/init', '/deploy now', '/Users/me/file.txt is broken'].entries()) s.prompt(at(5, 10, i), t);
  assert.equal(b.A.prompts, 6);
  assert.deepEqual(b.A.slash, { deploy: 1 });
});

test('paste marks are not words: the first prompt of the year is the first one with words', () => {
  const b = new Builder(2026), s = b.session({ id: 's' });
  s.prompt(at(1), '[Pasted text #1 +150 lines]');
  s.prompt(at(2), 'look at [Image #2] please');
  assert.deepEqual([b.A.prompts, b.A.promptWords, b.A.firstPrompt.text], [2, 3, 'look at please']);
});

test('Codex voice: a voice conversation is one request, until an ordinary turn', async () => {
  const item = (s, type, payload) => ({ timestamp: new Date(at(5, 10, 0) + s * 1000).toISOString(), type, payload });
  const said = (s, role, text, realtime_session_id = 'r1') => item(s, 'realtime_item', { type: 'transcript_segment', role, text, realtime_session_id });
  await home({ '.codex/sessions/2026/01/05/rollout-2026-01-05T10-00-00-v.jsonl': jsonl([
    item(0, 'session_meta', { id: 'v', cwd: '/p', originator: 'Codex Desktop', source: 'vscode' }),
    said(1, 'user', 'so we are building'), said(2, 'assistant', 'go on'), item(3, 'event_msg', { type: 'task_started' }), said(4, 'user', 'a robot'),
    item(5, 'event_msg', { type: 'user_message', message: 'typed by hand' }),
    said(6, 'user', 'and it is red'),
    said(7, 'user', 'another talk', 'r2'),
  ]) }, async run => {
    const A = (await run('codex')).parts.direct.A;
    assert.equal(A.prompts, 4);
    assert.equal(A.longestPrompt.words, 6); // "so we are building a robot"
  });
});

// ---------- time ----------
test('hours of a project are the union of its sessions; the longest run has no pause over 10 minutes', () => {
  const b = new Builder(2026);
  const work = (id, ...minutes) => { const s = b.session({ id, project: 'p' }); s.prompt(at(5, 10, minutes[0]), 'go'); for (const m of minutes.slice(1)) s.event(at(5, 10, m)); s.end(); };
  work('a', 0, 10, 20, 30, 40, 50, 59);  // 10:00–10:59
  work('b', 30, 40, 50, 60, 70, 80, 89); // half of it side by side
  work('c', 200, 205, 260, 262);         // a pause of 55 minutes
  const d = buildData(b.result(), { year: 2026 });
  assert.equal(d.projects[0].hours, 1.8); // minutes 0–89 of a+b (not 120), 6 + 13 of c (10 minutes of the pause count)
  assert.equal(d.totals.minutes, 109);
  assert.deepEqual(d.longestRun, { minutes: 59, date: '2026-01-05' });
});
