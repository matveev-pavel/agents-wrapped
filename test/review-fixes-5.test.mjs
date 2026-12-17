process.env.TZ = 'Europe/Berlin'; // fixtures were written in this time zone; day and year boundaries depend on it
// Regression checks for the fifth review round (claude, codex, opencode, bb). Each test fails on the code before it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { makeContext, runCollector, summarizePart } from '../scripts/lib/ctx.mjs';
import { pickCopy } from '../scripts/collectors/codex.mjs';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aw-review5-'));
const numbers = res => Object.fromEntries(Object.entries(res.parts || {}).map(([v, r]) => {
  const s = summarizePart(r);
  return [v, { sessions: s.sessions, prompts: s.prompts, assistantTurns: s.assistantTurns, tokens: s.tokens }];
}));
async function run(id, home, { year = 2026 } = {}) {
  const { ctx } = await makeContext({ year, home, env: {}, platform: 'darwin', log: () => {}, launchers: [] });
  return (await runCollector(id, ctx)).res;
}
const jsonl = rows => rows.map(r => JSON.stringify(r)).join('\n') + '\n';
const iso = ms => new Date(ms).toISOString();

// ---------- claude (#5) ----------
test('claude: a history prompt missing from the transcript does not take the slot of the next prompt typed 3 s later', async () => {
  const dir = tmp();
  try {
    const T = Date.UTC(2026, 4, 5, 10), CWD = '/Users/alice/p';
    const base = { cwd: CWD, sessionId: 's1', version: '3.1.0', entrypoint: 'cli' };
    const proj = path.join(dir, '.claude', 'projects', '-Users-alice-p');
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(proj, 's1.jsonl'), jsonl([
      { type: 'user', ...base, timestamp: iso(T + 3000), uuid: 'u1', message: { role: 'user', content: 'Second prompt, in the transcript' } },
      { type: 'assistant', ...base, timestamp: iso(T + 8000), uuid: 'a1', message: { id: 'm1', model: 'claude-sonnet-5-5', role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } } },
    ]));
    fs.writeFileSync(path.join(dir, '.claude', 'history.jsonl'), jsonl([
      { display: 'First prompt, lost from the transcript', pastedContents: {}, timestamp: T, project: CWD, sessionId: 's1' },
      { display: 'Second prompt, in the transcript', pastedContents: {}, timestamp: T + 3000, project: CWD, sessionId: 's1' },
    ]));
    const res = await run('claude', dir);
    assert.equal(numbers(res).direct.prompts, 2);
    assert.match(res.parts.direct.A.firstPrompt.text, /^First prompt/, 'the missing prompt is the one added');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------- codex (#20, #35) ----------
test('codex: with as many records in both, the uncompressed copy wins over a newer .zst', () => {
  const copy = (file, mtime) => ({ copy: { file, mtime }, result: { records: 5, ok: true } });
  assert.equal(pickCopy([copy('/a/rollout-x.jsonl.zst', 2000), copy('/b/rollout-x.jsonl', 1000)]).copy.file, '/b/rollout-x.jsonl');
  // a copy that read to the end still comes before the uncompressed one that broke off
  const broken = { copy: { file: '/b/rollout-x.jsonl', mtime: 1000 }, result: { records: 5, ok: false } };
  assert.equal(pickCopy([copy('/a/rollout-x.jsonl.zst', 2000), broken]).copy.file, '/a/rollout-x.jsonl.zst');
});

test('codex: on a continuation page of an automation whose first page is gone, the first typed message is a prompt', async () => {
  const dir = tmp();
  try {
    const ID = '019a0000-0000-7000-8000-0000000000d1', NEXT = '019a0000-0000-7000-8000-0000000000d2';
    const day = path.join(dir, '.codex', 'sessions', '2026', '07', '01');
    fs.mkdirSync(day, { recursive: true });
    const r = (ordinal, timestamp, type, payload) => ({ timestamp, ordinal, type, payload });
    fs.writeFileSync(path.join(day, `rollout-2026-07-01T11-00-00-${ID}_${NEXT}.jsonl`), jsonl([
      r(3, '2026-07-01T09:00:00.000Z', 'session_meta', { id: ID, cwd: '/Users/alice/p', originator: 'codex_cli_rs', cli_version: '0.200.0', source: 'cli',
        thread_source: 'automation', history_mode: 'paginated', history_base: { thread_id: ID, end_ordinal_exclusive: 3 } }),
      r(4, '2026-07-01T09:00:01.000Z', 'event_msg', { type: 'user_message', message: 'Now also fix the flaky test' }),
      r(5, '2026-07-01T09:00:02.000Z', 'event_msg', { type: 'agent_message', message: 'fixed' }),
      r(6, '2026-07-01T09:10:01.000Z', 'event_msg', { type: 'user_message', message: 'Automation: nightly\nAutomation ID: a1\nCheck the build' }),
    ]));
    const got = numbers(await run('codex', dir)).direct;
    assert.equal(got.prompts, 1, 'the typed message counts, the explicit automation header does not');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------- opencode (#36, #37) ----------
function opencodeDb(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE session_v2 (id text PRIMARY KEY, project_id text NOT NULL, parent_id text, fork_session_id text, slug text NOT NULL,
      directory text NOT NULL, title text, version text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL);
    CREATE TABLE session_message (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL,
      time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);`);
  return {
    session: (id, t) => db.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?,?,?,?)').run(id, 'prj', null, null, id, '/Users/alice/p', id, '2', t, t),
    user: (id, sid, seq, t, text) => db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?,?)').run(id, sid, 'user', seq, t, t, JSON.stringify({ text, files: [], time: { created: t } })),
    reply: (id, sid, seq, t, providerID) => db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?,?)').run(id, sid, 'assistant', seq, t, t, JSON.stringify({
      model: { id: providerID === 'claude-agent' ? 'claude-sonnet-5-5' : 'glm-5.4', providerID }, cost: 0,
      tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, time: { created: t, completed: t + 1000 },
      content: [{ type: 'text', text: 'ok' }] })),
    close: () => db.close(),
  };
}

test('opencode: a database row without messages of the year does not hide the JSON store of the same session', async () => {
  const dir = tmp();
  try {
    const root = path.join(dir, '.local', 'share', 'opencode'), T = Date.UTC(2026, 4, 2, 10);
    const db = opencodeDb(path.join(root, 'opencode.db'));
    db.session('ses_j', T); db.user('msg_new', 'ses_j', 1, Date.UTC(2025, 2, 1), 'an old message, migrated');
    db.close();
    const w = (rel, obj) => { const f = path.join(root, 'storage', rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(obj)); };
    w('session/prj/ses_j.json', { id: 'ses_j', directory: '/Users/alice/p', time: { created: T } });
    w('message/ses_j/msg_1.json', { id: 'msg_1', sessionID: 'ses_j', role: 'user', time: { created: T } });
    w('part/msg_1/prt_1.json', { id: 'prt_1', type: 'text', text: 'Prompt kept only in the JSON store' });
    w('message/ses_j/msg_2.json', { id: 'msg_2', sessionID: 'ses_j', role: 'assistant', modelID: 'glm-5.4', providerID: 'zai', tokens: { input: 5, output: 1 }, time: { created: T + 1000, completed: T + 2000 } });
    const got = numbers(await run('opencode', dir)).direct;
    assert.equal(got?.sessions, 1);
    assert.equal(got.prompts, 1);
    assert.equal(got.assistantTurns, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('opencode: an exchange is classified before the year filter (prompt on 31 December, claude-agent reply on 1 January)', async () => {
  const dir = tmp();
  try {
    const db = opencodeDb(path.join(dir, '.local', 'share', 'opencode', 'opencode.db'));
    const EVE = new Date(2025, 11, 31, 23, 50).getTime(), NY = new Date(2026, 0, 1, 0, 5).getTime();
    db.session('ses_ny', EVE);
    db.user('m1', 'ses_ny', 1, EVE, 'asked through Claude Code before midnight');
    db.reply('m2', 'ses_ny', 2, NY, 'claude-agent');
    db.close();
    const res = await run('opencode', dir, { year: 2025 });
    assert.deepEqual(numbers(res), {}, 'no prompt and no session in 2025');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------- bb (#39) ----------
test('bb: an input without a link to its turn is not given to the next agent session', async () => {
  const dir = tmp();
  try {
    fs.cpSync(path.join(FIX, 'bb', 'home'), dir, { recursive: true });
    const db = new DatabaseSync(path.join(dir, '.bb', 'bb.db'));
    db.exec('PRAGMA foreign_keys = OFF');
    const T = Date.UTC(2026, 9, 21, 9), J = JSON.stringify;
    const ins = (t, row) => { const k = Object.keys(row); db.prepare(`INSERT INTO ${t} (${k.map(c => `\`${c}\``).join(',')}) VALUES (${k.map(() => '?').join(',')})`).run(...Object.values(row)); };
    ins('threads', { id: 'thr_two', provider_id: 'codex', title: 'two', project_id: 'proj_demo', created_by_user_id: 'usr_local', status: 'idle',
      status_changed_at: T, latest_attention_at: T, updated_at: T, created_at: T });
    let seq = 0;
    const ev = (type, data, o = {}) => ins('events', { id: `evt_two_${++seq}`, thread_id: 'thr_two', scope_kind: o.turn ? 'turn' : 'thread', turn_id: o.turn ?? null,
      provider_thread_id: o.pt ?? null, sequence: seq, type, item_id: o.item ?? null, item_kind: o.kind ?? null, data: J(data), created_at: T + seq * 1000 });
    const request = (id, text) => ev('client/turn/requested', { initiator: 'user', requestId: id, input: [{ type: 'text', text }] });
    const turn = (pt, t, req) => {
      ev('turn/started', {}, { pt, turn: t });
      ev('turn/input/accepted', { clientRequestId: req }, { pt, turn: t });
      ev('item/completed', { item: { text: 'ok' } }, { pt, turn: t, item: `i-${t}`, kind: 'agentMessage' });
      ev('turn/completed', { status: 'completed' }, { pt, turn: t });
    };
    request('rq1', 'first, in the logged session'); ev('thread/identity', { providerThreadId: 'sid_a' }, { pt: 'sid_a' }); turn('sid_a', 't1', 'rq1');
    request('rq2', 'sent to the logged session, never accepted'); // the next event with an id belongs to another session
    request('rq3', 'first of the new session'); ev('thread/identity', { providerThreadId: 'sid_b' }, { pt: 'sid_b' }); turn('sid_b', 't2', 'rq3');
    db.close();
    const { ctx, launchers } = await makeContext({ year: 2026, home: dir, env: {}, platform: 'darwin', log: () => {}, launchers: ['bb'] });
    const bb = launchers.find(l => l.id === 'bb');
    const codexOf = async found => {
      const res = await bb.mod.collect({ ...ctx, foundSessionIds: new Set(found) });
      const a = (res.agents || []).find(x => x.agent === 'codex');
      return (a && numbers({ parts: a.parts }).bb) || { prompts: 0, assistantTurns: 0 };
    };
    const both = await codexOf(['sid_a', 'sid_b']);
    const got = await codexOf(['sid_a']);
    assert.equal(got.prompts - both.prompts, 1, 'only the prompt of sid_b');
    assert.equal(got.assistantTurns - both.assistantTurns, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
