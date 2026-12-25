process.env.TZ = 'Europe/Berlin'; // fixtures were written in this time zone; day and year boundaries depend on it
// Regression checks for review findings that a plain fixture home cannot show (numbers in brackets: review ids).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { makeContext, runCollector, summarizePart } from '../scripts/lib/ctx.mjs';
import { Via } from '../scripts/lib/via.mjs';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aw-review-'));
const numbers = res => Object.fromEntries(Object.entries(res.parts || {}).map(([v, r]) => {
  const s = summarizePart(r);
  return [v, { sessions: s.sessions, prompts: s.prompts, assistantTurns: s.assistantTurns, tokens: s.tokens, tools: s.tools }];
}));
async function run(id, home, { launchers = [], via = null, year = 2026 } = {}) {
  const { ctx } = await makeContext({ year, home, env: {}, platform: 'darwin', log: () => {}, launchers });
  if (via) { ctx.via = via; const homes = ctx.homes; ctx.homes = (a, d) => [...new Set([...homes(a, d), ...ctx.paths.existing(via.homes(a))])]; }
  return (await runCollector(id, ctx)).res;
}
const jsonl = rows => rows.map(r => JSON.stringify(r)).join('\n') + '\n';
const rec = (timestamp, type, payload) => ({ timestamp, type, payload });

// ---------- codex ----------
const MAIN = '019a0000-0000-7000-8000-000000000001';
const MAIN_FILE = `rollout-2026-06-10T10-00-00-${MAIN}.jsonl`;

test('codex (#20): a newer damaged .jsonl.zst copy does not replace the complete copy of the session', async () => {
  const dir = tmp();
  try {
    fs.cpSync(path.join(FIX, 'codex', 'home'), dir, { recursive: true });
    const live = path.join(dir, '.codex', 'sessions', '2026', '06', '10', MAIN_FILE);
    const arch = path.join(dir, '.codex', 'archived_sessions', MAIN_FILE + '.zst');
    // > 128 KB of incompressible filler right after the header, so a cut archive still has a readable header
    const lines = fs.readFileSync(live, 'utf8').split('\n').filter(Boolean);
    const filler = Array.from({ length: 2500 }, () => JSON.stringify(rec('2026-06-10T10:00:00.050Z', 'event_msg', { type: 'filler', text: crypto.randomBytes(90).toString('base64') })));
    const full = [lines[0], ...filler, ...lines.slice(1)].join('\n') + '\n';
    fs.writeFileSync(live, full);
    const old = new Date('2026-06-10T11:00:00Z'), newer = new Date('2026-06-11T11:00:00Z');
    fs.utimesSync(live, old, old);
    fs.rmSync(arch);
    const base = numbers(await run('codex', dir));
    assert.equal(base.direct.prompts, 2);

    const zst = zlib.zstdCompressSync(Buffer.from(full), { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } });
    for (const [kind, bytes] of [
      ['cut short', zst.subarray(0, Math.floor(zst.length * 0.6))],
      ['corrupt block', Buffer.from(zst.map((b, i) => (i === zst.length - 40 ? b ^ 0xff : b)))],
    ]) {
      fs.writeFileSync(arch, bytes);
      fs.utimesSync(arch, newer, newer);
      const res = await run('codex', dir);
      assert.deepEqual(numbers(res), base, kind);
      assert.ok(res.notes.some(n => /damaged or cut-off/.test(n)), `${kind}: note`);
    }
    // the damaged copy alone is still used for what it has (no complete copy to prefer)
    fs.rmSync(live);
    const res = await run('codex', dir);
    assert.ok(res.notes.some(n => /1 failed file reads/.test(n)), 'failed read is reported');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('codex (#21): `codex exec` that an agent runs inside a launcher folder is not a human session', async () => {
  const dir = tmp();
  try {
    const ws = path.join(dir, 'bbdata', 'workspaces', 'thr_1');
    const day = path.join(dir, '.codex', 'sessions', '2026', '06', '10');
    fs.mkdirSync(day, { recursive: true });
    const ID = '019a0000-0000-7000-8000-0000000000e1';
    fs.writeFileSync(path.join(day, `rollout-2026-06-10T10-00-00-${ID}.jsonl`), jsonl([
      rec('2026-06-10T10:00:00.000Z', 'session_meta', { id: ID, cwd: ws, originator: 'codex_exec', cli_version: '0.200.0', source: 'exec' }),
      rec('2026-06-10T10:00:00.500Z', 'turn_context', { model: 'gpt-6.2-sol' }),
      rec('2026-06-10T10:00:01.000Z', 'event_msg', { type: 'user_message', message: 'Review this diff' }),
      rec('2026-06-10T10:00:02.000Z', 'response_item', { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"git diff"}', call_id: 'c1' }),
      rec('2026-06-10T10:00:03.000Z', 'event_msg', { type: 'token_count', info: { last_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } } }),
      rec('2026-06-10T10:00:04.000Z', 'event_msg', { type: 'agent_message', message: 'Looks fine.' }),
    ]));
    const via = new Via([{ id: 'bb', label: 'bb', data: { cwdPrefixes: [path.join(dir, 'bbdata')], prefixSessionsAreChild: true } }]);
    const got = numbers(await run('codex', dir, { via })).bb;
    assert.ok(got, 'labelled bb');
    assert.equal(got.sessions, 0);
    assert.equal(got.prompts, 0);
    assert.equal(got.tokens.input, 100); // tokens and tools still count
    assert.equal(got.tools.Bash, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------- claude ----------
test('claude (#22): history.jsonl and stats-cache.json copied into a second profile root are counted once', async () => {
  const home = path.join(FIX, 'claude', 'home');
  const base = numbers(await run('claude', home));
  const dir = tmp();
  try {
    const copy = path.join(dir, 'orca', 'accounts', 'a1', '.claude');
    fs.cpSync(path.join(home, '.claude'), copy, { recursive: true });
    const via = new Via([{ id: 'orca', label: 'Orca', data: { agentHomes: { claude: [copy] } } }]);
    assert.deepEqual(numbers(await run('claude', home, { via })), base, 'full copy of the profile');
    fs.rmSync(path.join(copy, 'projects'), { recursive: true }); // a copy whose transcripts are gone
    assert.deepEqual(numbers(await run('claude', home, { via })), base, 'history and stats only');

    // the copy's own records still add up: one more history session and one more stats day
    fs.appendFileSync(path.join(copy, 'history.jsonl'), JSON.stringify({ display: 'Only in the copy', timestamp: Date.UTC(2026, 3, 1, 10), project: '/Users/alice/other', sessionId: 'h-copy' }) + '\n');
    const sc = JSON.parse(fs.readFileSync(path.join(copy, 'stats-cache.json'), 'utf8'));
    sc.dailyActivity.push({ date: '2026-03-01', messageCount: 4, sessionCount: 1, toolCallCount: 0 });
    fs.writeFileSync(path.join(copy, 'stats-cache.json'), JSON.stringify(sc));
    const got = numbers(await run('claude', home, { via }));
    assert.equal(got.direct.sessions, base.direct.sessions + 1);
    assert.equal(got.direct.prompts, base.direct.prompts + 1);
    const res = await run('claude', home, { via });
    assert.equal(res.parts.direct.A.days['2026-03-01'].stats, true, 'the copy\'s own day without a transcript');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------- launchers ----------
test('t3code, orca (#23): Antigravity conversations in their data dirs are found through a normal makeContext()', async () => {
  const lh = path.join(FIX, 'antigravity', 'launcher-homes');
  for (const [launcher, src, dst, conv] of [
    ['t3code', path.join(lh, 't3'), '.t3/userdata', 'conv-t3'],
    ['orca', path.join(lh, 'orca'), 'Library/Application Support/orca', 'conv-orca'],
  ]) {
    const dir = tmp();
    try {
      fs.cpSync(path.join(FIX, launcher, 'home'), dir, { recursive: true });
      fs.cpSync(src, path.join(dir, dst), { recursive: true });
      const { ctx, launchers } = await makeContext({ year: 2026, home: dir, env: {}, platform: 'darwin', log: () => {}, launchers: [launcher] });
      assert.ok(launchers[0].data?.agentHomes?.antigravity?.length, `${launcher}: agentHomes.antigravity`);
      const res = (await runCollector('antigravity', ctx)).res;
      const ids = Object.values(res.parts).flatMap(p => p.ids || []);
      assert.ok(ids.includes(conv), `${launcher}: ${conv} found (got ${ids.join(', ')})`);
      const s = Object.values(numbers(res)).reduce((n, p) => n + p.sessions, 0);
      assert.equal(s, 1, `${launcher}: one session`);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

test('bb (#24): threads of an agent whose native logs are all gone are read from bb.db, found ones are not', async () => {
  const home = path.join(FIX, 'bb', 'home');
  const { ctx, launchers } = await makeContext({ year: 2026, home, env: {}, platform: 'darwin', log: () => {} });
  const bb = launchers.find(l => l.id === 'bb');
  const idsOf = async agents => {
    const found = new Set();
    for (const a of agents) for (const p of Object.values((await runCollector(a, ctx)).res.parts || {})) for (const sid of p.ids || []) found.add(sid);
    return found;
  };
  const glm = async found => {
    const res = await bb.mod.collect({ ...ctx, foundSessionIds: found });
    const a = (res.agents || []).find(x => x.agent === 'opencode');
    return a ? summarizePart(a.parts.bb) : null;
  };
  // all logs present: only the thread whose OpenCode session is missing is filled in (as in the fixture)
  const all = await glm(await idsOf(['claude', 'codex', 'opencode']));
  assert.equal(all.sessions, 1);
  // no OpenCode logs at all: both glm threads come from bb.db
  const none = await glm(await idsOf(['claude', 'codex']));
  assert.equal(none.sessions, 2);
  assert.equal(none.prompts, all.prompts + 1);
  // claude and codex threads found in their logs are never read again
  const res = await bb.mod.collect({ ...ctx, foundSessionIds: await idsOf(['claude', 'codex']) });
  assert.deepEqual((res.agents || []).map(a => a.agent).sort(), ['acp-freehand', 'opencode']);
});

// ---------- aider ----------
test('aider (#25): tokens and a "Cost:" line of their own make one usage, so the logged cost covers those tokens', async () => {
  const res = await run('aider', path.join(FIX, 'aider', 'home'));
  const rows = Object.values(res.parts.direct.A.usage).map(d => d['claude-sonnet-5-5']).filter(Boolean);
  const total = k => rows.reduce((n, r) => n + r[k], 0);
  assert.equal(Math.round(total('usd') * 100), 7); // the logged $0.03 (own line) + $0.04 (same line), not the list price
  assert.equal(total('unpriced'), 0);
});

test('aider (#29): a run started on 31 December keeps its January prompts in the next year', async () => {
  const dir = tmp();
  try {
    const proj = path.join(dir, 'Projects', 'p');
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(proj, '.aider.chat.history.md'), [
      '# aider chat started at 2025-12-31 23:50:00', '', '> Main model: gpt-4o with diff edit format', '',
      '#### last prompt of the old year', '', 'Done.', '', '> Tokens: 1,000 sent, 100 received.', '',
      '#### first prompt of the new year', '', 'Done too.', '', '> Tokens: 2,000 sent, 200 received.', '',
    ].join('\n'));
    fs.writeFileSync(path.join(proj, '.aider.input.history'), [
      '', '# 2025-12-31 23:55:00.000000', '+last prompt of the old year',
      '', '# 2026-01-01 00:10:00.000000', '+first prompt of the new year', '',
    ].join('\n'));
    const y26 = numbers(await run('aider', dir, { year: 2026 })).direct;
    assert.equal(y26.sessions, 1);
    assert.equal(y26.prompts, 1);
    assert.equal(y26.tokens.input, 2000);
    const y25 = numbers(await run('aider', dir, { year: 2025 })).direct;
    assert.equal(y25.prompts, 1);
    assert.equal(y25.tokens.input, 1000);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------- kilo ----------
test('kilo (#28): messages only in session_message are read; a message in both tables counts once', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const home = path.join(FIX, 'kilo', 'home');
  const base = numbers(await run('kilo', home)).direct;
  const dir = tmp();
  try {
    fs.cpSync(home, dir, { recursive: true });
    const db = new DatabaseSync(path.join(dir, '.local', 'share', 'kilo', 'kilo.db'));
    const T = Date.UTC(2026, 4, 1, 10), J = JSON.stringify;
    db.exec(`CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL,
      call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal))`);
    const S = db.prepare('INSERT INTO session (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated) VALUES (?,?,?,?,?,?,?,?,?)');
    const M2 = db.prepare('INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?,?,?,?,?,?,?)');
    const asst = (ts, input, content = []) => J({ model: { id: 'gpt-5.4', providerID: 'kilo' }, cost: 0, tokens: { input, output: 5, reasoning: 0, cache: { read: 0, write: 0 } }, time: { created: ts, completed: ts + 1000 }, content });
    // only in the new table, content inline and in session_part
    S.run('ses_new', 'proj_1', null, 'new', '/Users/alice/proj-a', 'New', '7.10.0', T, T);
    M2.run('msg_n1', 'ses_new', 'user', 1, T, T, J({ text: 'Only in the new table', time: { created: T } }));
    M2.run('msg_n2', 'ses_new', 'synthetic', 2, T + 500, T + 500, J({ text: 'injected context', time: { created: T + 500 } }));
    M2.run('msg_n3', 'ses_new', 'assistant', 3, T + 1000, T + 2000, asst(T + 1000, 50, [{ type: 'text', text: 'ok' },
      { type: 'tool', id: 't1', name: 'bash', state: { input: { command: 'ls' } }, time: { created: T + 1200, completed: T + 1500 } }]));
    M2.run('msg_n4', 'ses_new', 'assistant', 4, T + 3000, T + 4000, asst(T + 3000, 7));
    db.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?,?,?)').run('msg_n4', 'ses_new', 0, 'tool', 't2', T + 3100, T + 3100, J({ id: 't2', name: 'grep', state: { input: { pattern: 'x' } } }));
    // in both tables: the shared message once, the new-table-only reply added
    const B = T + 86400e3;
    S.run('ses_both', 'proj_1', null, 'both', '/Users/alice/proj-a', 'Both', '7.10.0', B, B);
    db.prepare('INSERT INTO message VALUES (?,?,?,?,?)').run('msg_b1', 'ses_both', B, B, J({ role: 'user', time: { created: B } }));
    db.prepare('INSERT INTO part VALUES (?,?,?,?,?,?)').run('prt_b1', 'msg_b1', 'ses_both', B, B, J({ type: 'text', text: 'Shared prompt' }));
    M2.run('msg_b1', 'ses_both', 'user', 1, B, B, J({ text: 'Shared prompt', time: { created: B } }));
    M2.run('msg_b2', 'ses_both', 'assistant', 2, B + 1000, B + 2000, asst(B + 1000, 70));
    db.close();
    const res = await run('kilo', dir);
    const got = numbers(res).direct;
    assert.equal(got.sessions, base.sessions + 2);
    assert.equal(got.prompts, base.prompts + 2);
    assert.equal(got.assistantTurns, base.assistantTurns + 3);
    assert.equal(got.tokens.input, base.tokens.input + 50 + 7 + 70);
    assert.equal(got.tools.Bash, base.tools.Bash + 1);
    assert.equal(got.tools.Grep || 0, (base.tools.Grep || 0) + 1);
    assert.ok(!res.notes.some(n => /were not read/.test(n)));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
