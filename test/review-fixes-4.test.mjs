process.env.TZ = 'Europe/Berlin'; // fixtures were written in this time zone; day and year boundaries depend on it
// Regression checks for the fourth review round (collectors and launchers). Each test fails on the code before it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { makeContext, runCollector, summarizePart } from '../scripts/lib/ctx.mjs';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aw-review4-'));
const numbers = res => Object.fromEntries(Object.entries(res.parts || {}).map(([v, r]) => {
  const s = summarizePart(r);
  return [v, { sessions: s.sessions, prompts: s.prompts, assistantTurns: s.assistantTurns, tokens: s.tokens, tools: s.tools }];
}));
async function run(id, home, { year = 2026 } = {}) {
  const { ctx } = await makeContext({ year, home, env: {}, platform: 'darwin', log: () => {}, launchers: [] });
  return (await runCollector(id, ctx)).res;
}
const jsonl = rows => rows.map(r => JSON.stringify(r)).join('\n') + '\n';
const iso = ms => new Date(ms).toISOString();

// ---------- codex ----------
const CID = '019a0000-0000-7000-8000-0000000000c1', CNEXT = '019a0000-0000-7000-8000-0000000000c2';
const cmeta = (ts, extra = {}) => ({ timestamp: ts, ordinal: 0, type: 'session_meta', payload: { id: CID, cwd: '/Users/alice/p', originator: 'codex_cli_rs', cli_version: '0.200.0', source: 'cli', history_mode: 'paginated', ...extra } });
const crec = (ordinal, timestamp, type, payload) => ({ timestamp, ordinal, type, payload });
const tokens = n => ({ input_tokens: n, output_tokens: 0 });
const tokenCount = (ordinal, timestamp, total, last) => crec(ordinal, timestamp, 'event_msg', { type: 'token_count', info: { total_token_usage: tokens(total), last_token_usage: tokens(last) } });
function codexPages(dir, page1, page2, extra = {}) {
  const day = path.join(dir, '.codex', 'sessions', '2026', '07', '01');
  fs.mkdirSync(day, { recursive: true });
  if (page1) fs.writeFileSync(path.join(day, `rollout-2026-07-01T10-00-00-${CID}.jsonl`), jsonl([cmeta('2026-07-01T08:00:00.000Z', extra), ...page1]));
  fs.writeFileSync(path.join(day, `rollout-2026-07-01T11-00-00-${CID}_${CNEXT}.jsonl`), jsonl([
    { ...cmeta('2026-07-01T09:00:00.000Z', { ...extra, history_base: { thread_id: CID, end_ordinal_exclusive: 3 } }), ordinal: 3 }, ...page2]));
}

test('codex: the next page of a paginated session continues the running token total of the previous page', async () => {
  const dir = tmp();
  try {
    const page1 = [
      crec(1, '2026-07-01T08:00:01.000Z', 'event_msg', { type: 'user_message', message: 'first page prompt' }),
      tokenCount(2, '2026-07-01T08:00:03.000Z', 10, 10),
    ];
    const page2 = [tokenCount(4, '2026-07-01T09:00:03.000Z', 30, 20)];
    codexPages(dir, page1, page2);
    assert.equal(numbers(await run('codex', dir)).direct.tokens.input, 30, '10 + 20, the first growth of page 2 is kept');
    // without the previous page, the first record's own last_token_usage is what is known to be new
    fs.rmSync(dir, { recursive: true, force: true });
    codexPages(dir, null, [crec(4, '2026-07-01T09:00:01.000Z', 'event_msg', { type: 'user_message', message: 'second page prompt' }), ...page2]);
    assert.equal(numbers(await run('codex', dir)).direct.tokens.input, 20);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('codex: an automation run skips its starting message once per session, not once per page', async () => {
  const dir = tmp();
  try {
    codexPages(dir, [
      crec(1, '2026-07-01T08:00:01.000Z', 'event_msg', { type: 'user_message', message: 'Check the nightly build' }),
      crec(2, '2026-07-01T08:00:02.000Z', 'event_msg', { type: 'agent_message', message: 'done' }),
    ], [
      crec(4, '2026-07-01T09:00:01.000Z', 'event_msg', { type: 'user_message', message: 'Now also fix the flaky test' }),
      crec(5, '2026-07-01T09:00:02.000Z', 'event_msg', { type: 'agent_message', message: 'fixed' }),
    ], { thread_source: 'automation' });
    const got = numbers(await run('codex', dir)).direct;
    assert.equal(got.sessions, 1);
    assert.equal(got.prompts, 1, 'the typed message on page 2 is a prompt');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------- opencode ----------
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

test('opencode: an older copy of the database does not hide the rest of the session in opencode.db', async () => {
  const dir = tmp();
  try {
    const root = path.join(dir, '.local', 'share', 'opencode'), T = Date.UTC(2026, 4, 2, 10);
    const old = opencodeDb(path.join(root, 'opencode-old.db')); // sorts before opencode.db
    old.session('ses_x', T); old.user('msg_1', 'ses_x', 1, T, 'first prompt'); old.reply('msg_2', 'ses_x', 2, T + 1000, 'zai');
    old.close();
    const cur = opencodeDb(path.join(root, 'opencode.db'));
    cur.session('ses_x', T); cur.user('msg_1', 'ses_x', 1, T, 'first prompt'); cur.reply('msg_2', 'ses_x', 2, T + 1000, 'zai');
    cur.user('msg_3', 'ses_x', 3, T + 60000, 'second prompt'); cur.reply('msg_4', 'ses_x', 4, T + 61000, 'zai');
    cur.close();
    const got = numbers(await run('opencode', dir)).direct;
    assert.equal(got.sessions, 1);
    assert.equal(got.prompts, 2, 'the continuation in opencode.db counts, the shared prompt once');
    assert.equal(got.assistantTurns, 2);
    assert.equal(got.tokens.input, 20);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('opencode: an exchange through claude-agent is skipped whole, other exchanges of the session stay', async () => {
  const dir = tmp();
  try {
    const T = Date.UTC(2026, 4, 3, 10);
    const db = opencodeDb(path.join(dir, '.local', 'share', 'opencode', 'opencode.db'));
    db.session('ses_mixed', T);
    db.user('m1', 'ses_mixed', 1, T, 'asked through Claude Code'); db.reply('m2', 'ses_mixed', 2, T + 1000, 'claude-agent');
    db.user('m3', 'ses_mixed', 3, T + 60000, 'asked GLM'); db.reply('m4', 'ses_mixed', 4, T + 61000, 'zai-coding-plan');
    db.session('ses_claude', T + 3600e3);
    db.user('m5', 'ses_claude', 1, T + 3600e3, 'only Claude Code here'); db.reply('m6', 'ses_claude', 2, T + 3601e3, 'claude-agent');
    db.close();
    const res = await run('opencode', dir);
    const got = numbers(res).direct;
    assert.equal(got.sessions, 1, 'a session with nothing left is not created');
    assert.equal(got.prompts, 1);
    assert.equal(got.assistantTurns, 1);
    assert.ok(res.notes.some(n => /claude-agent/.test(n)));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------- launchers ----------
async function launcherSnapshot(home, lid) {
  const { ctx, launchers } = await makeContext({ year: 2026, home, env: {}, platform: 'darwin', log: () => {}, launchers: [lid] });
  const l = launchers.find(x => x.id === lid);
  const res = await l.mod.collect({ ...ctx, foundSessionIds: new Set() });
  const agents = Object.fromEntries((res.agents || (res.parts ? [{ agent: res.agent, parts: res.parts }] : [])).map(a => [a.agent, numbers({ parts: a.parts })]));
  const { firstDay, lastDay, ...stats } = l.data?.stats || {};
  return { agents, stats, sessions: l.data?.sessions.size };
}

test('t3code: a second copy of the state dir (userdata and dev) does not double threads, prompts or tokens', async () => {
  const dir = tmp();
  try {
    fs.cpSync(path.join(FIX, 't3code', 'home'), dir, { recursive: true });
    const base = await launcherSnapshot(dir, 't3code');
    assert.ok(base.agents.muse, 'T3-only driver read from statev2.sqlite');
    fs.cpSync(path.join(dir, '.t3', 'userdata'), path.join(dir, '.t3', 'dev'), { recursive: true });
    assert.deepEqual(await launcherSnapshot(dir, 't3code'), base);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('bb: a thread that ran two agent sessions, one of them in agent logs, adds the turns of the other from bb.db', async () => {
  const dir = tmp();
  try {
    fs.cpSync(path.join(FIX, 'bb', 'home'), dir, { recursive: true });
    const db = new DatabaseSync(path.join(dir, '.bb', 'bb.db'));
    db.exec('PRAGMA foreign_keys = OFF');
    const T = Date.UTC(2026, 9, 21, 9), J = JSON.stringify;
    const ins = (t, row) => { const k = Object.keys(row); db.prepare(`INSERT INTO ${t} (${k.map(c => `\`${c}\``).join(',')}) VALUES (${k.map(() => '?').join(',')})`).run(...Object.values(row)); };
    ins('threads', { id: 'thr_multi', provider_id: 'codex', title: 'multi', project_id: 'proj_demo', created_by_user_id: 'usr_local', status: 'idle',
      status_changed_at: T, latest_attention_at: T, updated_at: T, created_at: T });
    let seq = 0;
    const ev = (type, data, o = {}) => ins('events', { id: `evt_multi_${++seq}`, thread_id: 'thr_multi', scope_kind: o.turn ? 'turn' : 'thread', turn_id: o.turn ?? null,
      provider_thread_id: o.pt ?? null, sequence: seq, type, item_id: o.item ?? null, item_kind: o.kind ?? null, data: J(data), created_at: T + seq * 1000 });
    for (const [n, pt] of [[1, 'sid_logged'], [2, 'sid_only_in_bb']]) {
      ev('client/turn/requested', { initiator: 'user', requestId: `rq${n}`, input: [{ type: 'text', text: `prompt ${n}` }] });
      ev('thread/identity', { providerThreadId: pt }, { pt });
      ev('turn/started', {}, { pt, turn: `t${n}` });
      ev('turn/input/accepted', { clientRequestId: `rq${n}` }, { pt, turn: `t${n}` });
      ev('item/completed', { item: { text: `reply ${n}` } }, { pt, turn: `t${n}`, item: `i${n}`, kind: 'agentMessage' });
      ev('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 100 * n, outputTokens: 10 * n } } }, { pt, turn: `t${n}` });
      ev('turn/completed', { status: 'completed' }, { pt, turn: `t${n}` });
    }
    db.close();
    const { ctx, launchers } = await makeContext({ year: 2026, home: dir, env: {}, platform: 'darwin', log: () => {}, launchers: ['bb'] });
    const bb = launchers.find(l => l.id === 'bb');
    const codexOf = async found => {
      const res = await bb.mod.collect({ ...ctx, foundSessionIds: new Set(found) });
      const a = (res.agents || []).find(x => x.agent === 'codex');
      return (a && numbers({ parts: a.parts }).bb) || { prompts: 0, assistantTurns: 0, tokens: { input: 0 } };
    };
    // other codex threads of the fixture are read too: compare with both sessions found in agent logs
    const both = await codexOf(['sid_logged', 'sid_only_in_bb']);
    const got = await codexOf(['sid_logged']);
    assert.equal(got.prompts - both.prompts, 1, 'the prompt of the second session');
    assert.equal(got.assistantTurns - both.assistantTurns, 1);
    assert.equal(got.tokens.input - both.tokens.input, 200, 'its own running total');
    const all = await codexOf([]);
    assert.equal(all.prompts - both.prompts, 2, 'no session found: the whole thread');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('conductor: a chat started by another chat\'s agent is a child in collect() and in the message count', async () => {
  const dir = tmp();
  try {
    // openDb keeps one snapshot of a file per process: the changed database lives in its own copy of the home
    const fixture = path.join(FIX, 'conductor', 'home');
    fs.cpSync(fixture, dir, { recursive: true });
    const file = path.join(dir, 'Library', 'Application Support', 'com.conductor.app', 'conductor.db');
    const base = await launcherSnapshot(fixture, 'conductor');
    const db = new DatabaseSync(file);
    const at = '2026-09-15 12:30:00';
    db.prepare(`INSERT INTO sessions (id, workspace_id, agent_type, title, model, is_hidden, created_at, last_message_at, created_by_session_id) VALUES ('s-muse-sub', 'ws3', 'muse', 'chat', 'muse-1', 0, ?, ?, 's-muse')`).run(at, at);
    db.prepare(`INSERT INTO session_messages (id, session_id, role, content, created_at, sent_at) VALUES ('m9', 's-muse-sub', 'user', 'Sub-task from the agent', ?, ?)`).run(at, at);
    db.close();
    const got = await launcherSnapshot(dir, 'conductor');
    assert.equal(got.agents.muse.conductor.prompts, base.agents.muse.conductor.prompts, 'no prompt');
    assert.equal(got.agents.muse.conductor.sessions, base.agents.muse.conductor.sessions, 'no session');
    assert.equal(got.stats.messages, base.stats.messages, 'not a human message');
    assert.equal(got.stats.childThreads, base.stats.childThreads + 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------- claude ----------
const CWD = '/Users/alice/p';
const cuser = (sid, ms, content) => ({ type: 'user', cwd: CWD, sessionId: sid, version: '3.1.0', entrypoint: 'cli', timestamp: iso(ms), uuid: `u-${sid}-${ms}`, message: { role: 'user', content } });
const casst = (sid, ms) => ({ type: 'assistant', cwd: CWD, sessionId: sid, version: '3.1.0', entrypoint: 'cli', timestamp: iso(ms), uuid: `a-${sid}-${ms}`,
  message: { id: `msg-${sid}-${ms}`, model: 'claude-sonnet-5-5', role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } } });

test('claude: a prompt that starts with HTML is a prompt; only Claude Code\'s own wrappers are not', async () => {
  const dir = tmp();
  try {
    const T = Date.UTC(2026, 4, 5, 10), HTML = '<button>Save</button> is inaccessible. Fix it.';
    const proj = path.join(dir, '.claude', 'projects', '-Users-alice-p');
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(proj, 's1.jsonl'), jsonl([
      cuser('s1', T, HTML), casst('s1', T + 5000),
      cuser('s1', T + 60000, '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>'), casst('s1', T + 65000),
      cuser('s1', T + 120000, '<scheduled-task name="nightly">Check the build</scheduled-task>'), casst('s1', T + 125000),
      cuser('s1', T + 180000, '<local-command-stdout>done</local-command-stdout>'),
      cuser('s1', T + 240000, [{ type: 'text', text: '<ide_opened_file>The user opened a.ts</ide_opened_file>' }, { type: 'text', text: 'Explain this file' }]), casst('s1', T + 245000),
    ]));
    // the same prompt in history.jsonl: matched to the transcript's prompt, not added again
    fs.writeFileSync(path.join(dir, '.claude', 'history.jsonl'), jsonl([
      { display: HTML, pastedContents: {}, timestamp: T + 500, project: CWD, sessionId: 's1' },
      { display: 'Explain this file', pastedContents: {}, timestamp: T + 240500, project: CWD, sessionId: 's1' },
    ]));
    const got = numbers(await run('claude', dir)).direct;
    assert.equal(got.sessions, 1);
    assert.equal(got.prompts, 2, 'the HTML prompt and the prompt after the IDE context, once each');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------- interrupts carry their time: a cancel in the old year is not counted ----------
test('interrupts outside the year are not counted (claude, roo through the shared Cline task reader)', async () => {
  const dir = tmp();
  try {
    const OLD = Date.UTC(2025, 11, 31, 20), NEW = Date.UTC(2026, 0, 2, 10);
    const proj = path.join(dir, '.claude', 'projects', '-Users-alice-p');
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(proj, 's1.jsonl'), jsonl([
      cuser('s1', OLD, 'old prompt'), casst('s1', OLD + 1000),
      cuser('s1', OLD + 2000, [{ type: 'tool_result', tool_use_id: 't1', content: '[Request interrupted by user for tool use]' }]),
      cuser('s1', OLD + 3000, '[Request interrupted by user]'),
      cuser('s1', NEW, 'new prompt'), casst('s1', NEW + 1000),
    ]));
    const tasks = path.join(dir, 'Library', 'Application Support', 'Code', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline', 'tasks', 'task-1');
    fs.mkdirSync(tasks, { recursive: true });
    const req = (ts, extra = {}) => ({ ts, type: 'say', say: 'api_req_started', text: JSON.stringify({ tokensIn: 10, tokensOut: 1, ...extra }) });
    fs.writeFileSync(path.join(tasks, 'ui_messages.json'), JSON.stringify([
      { ts: OLD, type: 'say', say: 'text', text: 'Old task' }, req(OLD + 1000, { cancelReason: 'user_cancelled' }),
      { ts: NEW, type: 'say', say: 'user_feedback', text: 'Continue in the new year' }, req(NEW + 1000),
    ]));
    for (const id of ['claude', 'roo']) {
      const res = await run(id, dir);
      assert.equal(res.parts.direct.A.prompts, 1, `${id}: prompt of the year`);
      assert.equal(res.parts.direct.A.interrupts, 0, `${id}: the cancel of 31 December is not this year's`);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
