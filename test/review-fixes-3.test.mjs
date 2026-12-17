process.env.TZ = 'Europe/Berlin'; // fixtures were written in this time zone; day and year boundaries depend on it
// Regression checks for the third review round (collectors and the bb launcher). Each test fails on the code before it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { makeContext, runCollector, summarizePart } from '../scripts/lib/ctx.mjs';
import { Via } from '../scripts/lib/via.mjs';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aw-review3-'));
const numbers = res => Object.fromEntries(Object.entries(res.parts || {}).map(([v, r]) => {
  const s = summarizePart(r);
  return [v, { sessions: s.sessions, prompts: s.prompts, assistantTurns: s.assistantTurns, tokens: s.tokens, tools: s.tools }];
}));
async function run(id, home, { via = null, year = 2026 } = {}) {
  const { ctx } = await makeContext({ year, home, env: {}, platform: 'darwin', log: () => {}, launchers: [] });
  if (via) { ctx.via = via; const homes = ctx.homes; ctx.homes = (a, d) => [...new Set([...homes(a, d), ...ctx.paths.existing(via.homes(a))])]; }
  return (await runCollector(id, ctx)).res;
}
const jsonl = rows => rows.map(r => JSON.stringify(r)).join('\n') + '\n';
const iso = ms => new Date(ms).toISOString();

// ---------- claude ----------
const CWD = '/Users/alice/p';
const cuser = (sid, ms, content, ep = 'cli') => ({ type: 'user', cwd: CWD, sessionId: sid, version: '3.1.0', entrypoint: ep, timestamp: iso(ms), uuid: `u-${sid}-${ms}`, message: { role: 'user', content } });
const casst = (sid, ms, ep = 'cli') => ({ type: 'assistant', cwd: CWD, sessionId: sid, version: '3.1.0', entrypoint: ep, timestamp: iso(ms), uuid: `a-${sid}-${ms}`,
  message: { id: `msg-${sid}-${ms}`, model: 'claude-sonnet-5-5', role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } } });
const hist = (ms, display, sessionId, project = CWD) => ({ display, pastedContents: {}, timestamp: ms, project, ...(sessionId ? { sessionId } : {}) });
function claudeHome(dir, transcripts, history) {
  const proj = path.join(dir, '.claude', 'projects', '-Users-alice-p');
  fs.mkdirSync(proj, { recursive: true });
  for (const [sid, rows] of Object.entries(transcripts)) fs.writeFileSync(path.join(proj, sid + '.jsonl'), jsonl(rows));
  if (history) fs.writeFileSync(path.join(dir, '.claude', 'history.jsonl'), jsonl(history));
}

test('claude: a prompt of a transcript session that only history.jsonl has is added to that session, once', async () => {
  const dir = tmp();
  try {
    const T = Date.UTC(2026, 4, 5, 10);
    claudeHome(dir, {
      s1: [cuser('s1', T, 'first prompt'), casst('s1', T + 5000),
        cuser('s1', T + 120000, 'queued while busy'), casst('s1', T + 125000)], // typed at T+10 s, sent 2 min later
    }, [
      hist(T + 1000, 'first prompt', 's1'),           // in the transcript (same time)
      hist(T + 10000, 'queued while busy', 's1'),     // in the transcript (same text, sent later)
      hist(T + 3600000, 'second prompt only in history', 's1'), // the transcript is incomplete
      hist(T + 3700000, '/clear', 's1'), hist(T + 3800000, '/exit', 's1'), // logged in the next session's transcript or nowhere
    ]);
    const got = numbers(await run('claude', dir)).direct;
    assert.equal(got.prompts, 3);
    assert.equal(got.sessions, 1, 'no second session for the same id');
    assert.equal(got.assistantTurns, 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('claude: an old history line without a session id is not hidden by a prompt of another session in the folder', async () => {
  const dir = tmp();
  try {
    const T = Date.UTC(2026, 4, 6, 10);
    // a VS Code session (its prompts are not in history.jsonl) and a deleted CLI session typing in the same folder
    claudeHome(dir, { v1: [cuser('v1', T, 'Refactor the parser', 'claude-vscode'), casst('v1', T + 5000, 'claude-vscode')] }, [
      hist(T + 2000, 'Write docs for the API', null),  // another session: added
      hist(T + 30000, 'Refactor the parser', null),    // same text, but 30 s away: added too
    ]);
    let got = numbers(await run('claude', dir)).direct;
    assert.equal(got.prompts, 3);
    // the same prompt recorded both ways is counted once
    fs.writeFileSync(path.join(dir, '.claude', 'history.jsonl'), jsonl([hist(T + 1000, 'Refactor the parser', null)]));
    got = numbers(await run('claude', dir)).direct;
    assert.equal(got.prompts, 1);
    assert.equal(got.sessions, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('claude: stats-cache days of independent profiles add up, a copied record counts once', async () => {
  const dir = tmp();
  try {
    const main = path.join(dir, '.claude'), copy = path.join(dir, 'orca', 'a1', '.claude');
    fs.mkdirSync(main, { recursive: true }); fs.mkdirSync(copy, { recursive: true });
    const sc = (n, s) => JSON.stringify({ version: 5, dailyActivity: [{ date: '2026-03-01', messageCount: n, sessionCount: s, toolCallCount: 0 }], dailyModelTokens: [], modelUsage: {} });
    const via = new Via([{ id: 'orca', label: 'Orca', data: { agentHomes: { claude: [copy] } } }]);
    fs.writeFileSync(path.join(main, 'stats-cache.json'), sc(4, 1));
    fs.writeFileSync(path.join(copy, 'stats-cache.json'), sc(6, 2));
    const res = await run('claude', dir, { via });
    assert.equal(res.parts.direct.A.assistantTurns, 5); // 2 + 3
    assert.equal(res.parts.direct.A.days['2026-03-01'].sessions, 3);
    fs.writeFileSync(path.join(copy, 'stats-cache.json'), sc(4, 1));
    const same = await run('claude', dir, { via });
    assert.equal(same.parts.direct.A.assistantTurns, 2);
    assert.equal(same.parts.direct.A.days['2026-03-01'].sessions, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('claude: a stats-cache.json of the wrong shape is skipped with a note, transcripts and other snapshots stay', async () => {
  const dir = tmp();
  try {
    const T = Date.UTC(2026, 4, 5, 10);
    claudeHome(dir, { s1: [cuser('s1', T, 'hello'), casst('s1', T + 5000)] });
    const copy = path.join(dir, 'orca', 'a1', '.claude');
    fs.mkdirSync(copy, { recursive: true });
    fs.writeFileSync(path.join(dir, '.claude', 'stats-cache.json'), JSON.stringify({ dailyActivity: [{ date: '2026-03-01', messageCount: 4, sessionCount: 1 }] }));
    const via = new Via([{ id: 'orca', label: 'Orca', data: { agentHomes: { claude: [copy] } } }]);
    for (const bad of [{ dailyActivity: {} }, { dailyModelTokens: 'x' }, { modelUsage: [] }, { dailyActivity: [null] }, [1, 2]]) {
      fs.writeFileSync(path.join(copy, 'stats-cache.json'), JSON.stringify(bad));
      const res = await run('claude', dir, { via });
      const got = numbers(res).direct;
      assert.equal(got.prompts, 1, JSON.stringify(bad));
      assert.equal(got.assistantTurns, 1 + 2, `${JSON.stringify(bad)}: the good snapshot is still read`);
      assert.ok(res.notes.some(n => /stats-cache\.json skipped/.test(n)), `${JSON.stringify(bad)}: note`);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------- cursor ----------
test('cursor: an IDE copy with dated but empty bubbles does not hide the full transcript of the session', async () => {
  const home = path.join(FIX, 'cursor', 'home');
  const base = numbers(await run('cursor', home));
  const dir = tmp();
  try {
    fs.cpSync(home, dir, { recursive: true });
    const C7 = '77777777-0000-4000-8000-000000000007', t7 = Date.UTC(2026, 10, 25, 8, 0, 0);
    const db = new DatabaseSync(path.join(dir, 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'state.vscdb'));
    const kv = db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)');
    kv.run(`composerData:${C7}`, JSON.stringify({ _v: 10, composerId: C7, createdAt: t7, lastUpdatedAt: t7 + 60000, status: 'completed',
      fullConversationHeadersOnly: [{ bubbleId: 'z1', type: 1 }, { bubbleId: 'z2', type: 2 }] }));
    kv.run(`bubbleId:${C7}:z1`, JSON.stringify({ bubbleId: 'z1', type: 1, text: '', createdAt: iso(t7) }));
    kv.run(`bubbleId:${C7}:z2`, JSON.stringify({ bubbleId: 'z2', type: 2, text: '', createdAt: iso(t7 + 1000) }));
    db.close();
    assert.deepEqual(numbers(await run('cursor', dir)), base);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------- codex ----------
const rec = (timestamp, type, payload) => ({ timestamp, type, payload });

test('codex: an automation started on 31 December does not swallow the first typed prompt of January', async () => {
  const dir = tmp();
  try {
    const ID = '019a0000-0000-7000-8000-0000000000a1';
    const day = path.join(dir, '.codex', 'sessions', '2025', '12', '31');
    fs.mkdirSync(day, { recursive: true });
    fs.writeFileSync(path.join(day, `rollout-2025-12-31T21-00-00-${ID}.jsonl`), jsonl([
      rec('2025-12-31T20:00:00.000Z', 'session_meta', { id: ID, cwd: '/Users/alice/p', originator: 'codex_cli_rs', cli_version: '0.200.0', source: 'cli', thread_source: 'automation' }),
      rec('2025-12-31T20:00:00.500Z', 'turn_context', { model: 'gpt-6.2-sol' }),
      rec('2025-12-31T20:00:01.000Z', 'event_msg', { type: 'user_message', message: 'Check the inbox and summarize it' }),
      rec('2025-12-31T20:00:05.000Z', 'event_msg', { type: 'agent_message', message: 'Summary ready.' }),
      rec('2025-12-31T20:00:06.000Z', 'event_msg', { type: 'task_complete' }),
      rec('2026-01-03T10:00:00.000Z', 'event_msg', { type: 'task_started' }),
      rec('2026-01-03T10:00:01.000Z', 'event_msg', { type: 'user_message', message: 'Please also archive the old mail' }),
      rec('2026-01-03T10:00:05.000Z', 'event_msg', { type: 'agent_message', message: 'Archived.' }),
    ]));
    const y26 = numbers(await run('codex', dir)).direct;
    assert.equal(y26.prompts, 1);
    assert.equal(y26.assistantTurns, 1);
    const y25 = numbers(await run('codex', dir, { year: 2025 })).direct;
    assert.equal(y25.prompts, 0, 'the automation start is not a prompt');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('codex: a newer .jsonl.zst cut at a line break does not replace the complete copy', async () => {
  const MAIN = '019a0000-0000-7000-8000-000000000001', FILE = `rollout-2026-06-10T10-00-00-${MAIN}.jsonl`;
  const dir = tmp();
  try {
    fs.cpSync(path.join(FIX, 'codex', 'home'), dir, { recursive: true });
    const live = path.join(dir, '.codex', 'sessions', '2026', '06', '10', FILE);
    const arch = path.join(dir, '.codex', 'archived_sessions', FILE + '.zst');
    fs.rmSync(arch);
    const old = new Date('2026-06-10T11:00:00Z'), newer = new Date('2026-06-11T11:00:00Z');
    fs.utimesSync(live, old, old);
    const base = numbers(await run('codex', dir));
    const lines = fs.readFileSync(live, 'utf8').split('\n').filter(Boolean);
    // a valid archive of only the first lines: every line parses and the decoder reports no error
    fs.writeFileSync(arch, zlib.zstdCompressSync(Buffer.from(lines.slice(0, 3).join('\n') + '\n')));
    fs.utimesSync(arch, newer, newer);
    const res = await run('codex', dir);
    assert.deepEqual(numbers(res), base);
    assert.ok(res.notes.some(n => /damaged or cut-off/.test(n)));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('codex: the pages of a paginated session are read together, the overlap once; same-name copies stay copies', async () => {
  const dir = tmp();
  try {
    const ID = '019a0000-0000-7000-8000-0000000000b1', NEXT = '019a0000-0000-7000-8000-0000000000b2';
    const day = path.join(dir, '.codex', 'sessions', '2026', '07', '01');
    fs.mkdirSync(day, { recursive: true });
    const meta = (ts, extra = {}) => ({ timestamp: ts, ordinal: 0, type: 'session_meta', payload: { id: ID, cwd: '/Users/alice/p', originator: 'codex_cli_rs', cli_version: '0.200.0', source: 'cli', history_mode: 'paginated', ...extra } });
    const r = (ordinal, timestamp, type, payload) => ({ timestamp, ordinal, type, payload });
    const usage = (ordinal, timestamp, n) => r(ordinal, timestamp, 'token_usage_record', { response_id: 'resp' + ordinal, model: 'gpt-6.2-sol', usage: { input_tokens: n, output_tokens: 1 } });
    // page 1: ordinals 0..5; ordinals 4..5 are written again at the start of page 2
    fs.writeFileSync(path.join(day, `rollout-2026-07-01T10-00-00-${ID}.jsonl`), jsonl([
      meta('2026-07-01T08:00:00.000Z'),
      r(1, '2026-07-01T08:00:01.000Z', 'event_msg', { type: 'user_message', message: 'first page prompt' }),
      r(2, '2026-07-01T08:00:02.000Z', 'event_msg', { type: 'agent_message', message: 'one' }),
      usage(3, '2026-07-01T08:00:03.000Z', 100),
      r(4, '2026-07-01T09:00:01.000Z', 'event_msg', { type: 'user_message', message: 'prompt at the page break' }),
      usage(5, '2026-07-01T09:00:03.000Z', 10),
    ]));
    fs.writeFileSync(path.join(day, `rollout-2026-07-01T11-00-00-${ID}_${NEXT}.jsonl`), jsonl([
      { ...meta('2026-07-01T09:00:00.000Z', { history_base: { thread_id: ID, end_ordinal_exclusive: 4 } }), ordinal: 4 },
      r(4, '2026-07-01T09:00:01.000Z', 'event_msg', { type: 'user_message', message: 'prompt at the page break' }),
      usage(5, '2026-07-01T09:00:03.000Z', 10),
      r(6, '2026-07-01T09:30:01.000Z', 'event_msg', { type: 'user_message', message: 'second page prompt' }),
      usage(7, '2026-07-01T09:30:03.000Z', 1000),
    ]));
    const res = await run('codex', dir);
    const got = numbers(res).direct;
    assert.equal(got.sessions, 1);
    assert.equal(got.prompts, 3);
    assert.equal(got.tokens.input, 1110);
    assert.ok(res.notes.some(n => /several files/.test(n)));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------- kilo ----------
test('kilo: a v1 message whose data is cut-off JSON gives way to the session_message copy', async () => {
  const home = path.join(FIX, 'kilo', 'home');
  const base = numbers(await run('kilo', home)).direct;
  const dir = tmp();
  try {
    fs.cpSync(home, dir, { recursive: true });
    const db = new DatabaseSync(path.join(dir, '.local', 'share', 'kilo', 'kilo.db'));
    const T = Date.UTC(2026, 4, 2, 10), J = JSON.stringify;
    db.prepare('INSERT INTO session (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated) VALUES (?,?,?,?,?,?,?,?,?)')
      .run('ses_cut', 'proj_1', null, 'cut', '/Users/alice/proj-a', 'Cut', '7.10.0', T, T);
    db.prepare('INSERT INTO message VALUES (?,?,?,?,?)').run('msg_c1', 'ses_cut', T, T, '{"role":"user","time":{"crea');
    db.prepare('INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?,?,?,?,?,?,?)')
      .run('msg_c1', 'ses_cut', 'user', 1, T, T, J({ text: 'Prompt saved in both tables', time: { created: T } }));
    db.close();
    const res = await run('kilo', dir);
    const got = numbers(res).direct;
    assert.equal(got.prompts, base.prompts + 1);
    assert.equal(got.sessions, base.sessions + 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------- bb ----------
test('bb: a copy of the data dir next to ~/.bb does not double threads read from bb.db or the launcher stats', async () => {
  const dir = tmp();
  try {
    fs.cpSync(path.join(FIX, 'bb', 'home'), dir, { recursive: true });
    const snapshot = async () => {
      const { ctx, launchers } = await makeContext({ year: 2026, home: dir, env: {}, platform: 'darwin', log: () => {} });
      const bb = launchers.find(l => l.id === 'bb');
      const res = await bb.mod.collect({ ...ctx, foundSessionIds: new Set() });
      const agents = Object.fromEntries((res.agents || []).map(a => [a.agent, numbers({ parts: a.parts })]));
      const { firstDay, lastDay, ...stats } = bb.data.stats;
      return { agents, stats, sessions: bb.data.sessions.size };
    };
    const base = await snapshot();
    assert.ok(Object.keys(base.agents).length >= 2, 'threads are read from bb.db');
    fs.cpSync(path.join(dir, '.bb'), path.join(dir, '.bb-copy'), { recursive: true });
    assert.deepEqual(await snapshot(), base, 'full copy');
    // the most complete copy is read: here the copy, after the original lost events of a thread
    const db = new DatabaseSync(path.join(dir, '.bb', 'bb.db'));
    db.exec("DELETE FROM events WHERE thread_id = 'thr_free' AND sequence > (SELECT min(sequence) FROM events WHERE thread_id = 'thr_free')");
    db.close();
    assert.deepEqual((await snapshot()).agents, base.agents, 'most complete copy');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
