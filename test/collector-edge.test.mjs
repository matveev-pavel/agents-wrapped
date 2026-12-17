process.env.TZ = 'Europe/Berlin'; // fixtures were written in this time zone; day and year boundaries depend on it
// Collector edge cases that a plain fixture home cannot show:
//   1. the same sessions in two data roots (the standard one and a launcher's per-account home) are counted once,
//      and the most complete copy wins;
//   2. a corrupt Gemini projects.json does not stop the collector;
//   3. the sqlite3 CLI fallback (Node without node:sqlite) reads BLOB columns the same as node:sqlite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeContext, runCollector, summarizePart } from '../scripts/lib/ctx.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIX = path.join(ROOT, 'test', 'fixtures');
const expected = id => JSON.parse(fs.readFileSync(path.join(FIX, id, 'expected.json'), 'utf8'));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aw-edge-'));

// Numbers of every part, without the fields that depend on nothing but the input (models are covered by fixtures).
const numbers = res => Object.fromEntries(Object.entries(res.parts || {}).map(([v, r]) => {
  const s = summarizePart(r);
  return [v, { sessions: s.sessions, prompts: s.prompts, assistantTurns: s.assistantTurns, tokens: s.tokens, tools: s.tools }];
}));

async function run(id, home, { extraHomes = [], platform } = {}) {
  const exp = expected(id);
  const { ctx } = await makeContext({ year: exp.year || 2026, home, env: exp.env || {}, platform: platform || exp.platform || 'darwin', log: () => {}, launchers: [] });
  if (extraHomes.length) {
    const homes = ctx.homes;
    ctx.homes = (agentId, defaults) => (agentId === id ? [...homes(agentId, defaults), ...extraHomes] : homes(agentId, defaults));
  }
  return (await runCollector(id, ctx)).res;
}

// ---------- 1. one copy per session across roots ----------
// [collector, data roots inside the fixture home that a launcher could report again from another place]
const DUPES = [
  ['pi', ['.pi/agent', '.omp/agent']],
  ['amp', ['.local/share/amp']],
  ['goose', ['.local/share/goose']],
  ['kimi', ['.kimi-code', '.kimi']],
  ['zed', ['Library/Application Support/Zed']],
  ['warp', ['.local/state/warp-terminal']],
  ['droid', ['.factory/sessions']],
];
for (const [id, roots] of DUPES) {
  test(`${id}: a session copied into a second root is counted once`, async () => {
    const home = path.join(FIX, id, 'home');
    const base = numbers(await run(id, home));
    assert.ok(Object.keys(base).length, `${id}: fixture has data`);
    const dir = tmp();
    try {
      const extra = roots.map((r, i) => { const dst = path.join(dir, `copy${i}`); fs.cpSync(path.join(home, r), dst, { recursive: true }); return dst; });
      assert.deepEqual(numbers(await run(id, home, { extraHomes: extra })), base);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
}

test('pi: of two copies of a session the fuller one wins, whichever root it is in', async () => {
  const home = path.join(FIX, 'pi', 'home');
  const base = numbers(await run('pi', home));
  const dir = tmp();
  try {
    const rel = path.join('sessions', '--Users-me-proj--', '2026-06-10T10-00-00-000Z_pi-s1.jsonl');
    // a launcher's root with the full session and a standard root where it was cut short (e.g. synced half-way)
    const std = path.join(dir, 'std'), extra = path.join(dir, 'extra');
    fs.cpSync(path.join(home, '.pi', 'agent'), std, { recursive: true });
    fs.cpSync(path.join(home, '.pi', 'agent'), extra, { recursive: true });
    const lines = fs.readFileSync(path.join(std, rel), 'utf8').split('\n').filter(Boolean);
    fs.writeFileSync(path.join(std, rel), lines.slice(0, 3).join('\n') + '\n');
    const res = await run('pi', home, { extraHomes: [std, extra] });
    assert.deepEqual(numbers(res), base);
    assert.ok(res.notes.some(n => /duplicate session file/.test(n)), 'note about skipped copies');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('antigravity: conversations in launcher layouts (T3 Code, Orca) are read like ~/.gemini/antigravity-cli', async () => {
  const home = path.join(FIX, 'antigravity', 'home'), lh = path.join(FIX, 'antigravity', 'launcher-homes');
  const base = numbers(await run('antigravity', home));
  const extra = [path.join(lh, 't3', 'providers', 'antigravity'), path.join(lh, 'orca', 'agy-sessions')];
  const got = numbers(await run('antigravity', home, { extraHomes: extra }));
  assert.equal(got.direct.sessions, base.direct.sessions + 2);
  assert.equal(got.direct.prompts, base.direct.prompts + 2); // the text after <system_instructions> only
  assert.equal(got.direct.tokens.input, base.direct.tokens.input + 1000);
  // a copy of the same conversation in another root: still counted once
  const dir = tmp();
  try {
    fs.cpSync(extra[0], dir, { recursive: true });
    assert.deepEqual(numbers(await run('antigravity', home, { extraHomes: [...extra, dir] })), got);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------- 2. corrupt Gemini projects.json ----------
test('gemini: a corrupt projects.json does not stop the collector', async () => {
  const dir = tmp();
  try {
    fs.cpSync(path.join(FIX, 'gemini', 'home'), dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.gemini', 'projects.json'), '{"projects": {"/Users/alice/proj": "pro');
    const got = numbers(await run('gemini', dir));
    const want = expected('gemini').parts.direct;
    for (const k of ['sessions', 'prompts', 'assistantTurns']) assert.equal(got.direct?.[k], want[k], `gemini.direct.${k}`);
    assert.deepEqual(got.direct.tokens, want.tokens);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------- 3. sqlite3 CLI fallback ----------
// `node --no-experimental-sqlite` hides node:sqlite, so openDb() goes through the sqlite3 CLI (db.cli === true), where
// BLOB columns come back as text. Every SQLite collector must give the same numbers as with node:sqlite.
const SQLITE = ['zed', 'warp', 'cursor', 'antigravity', 'goose', 'crush', 'kilo', 'cline', 'opencode', 'copilot', 'kiro'];
const hasCli = spawnSync('sqlite3', ['-version']).status === 0;
const probe = spawnSync(process.execPath, ['--no-experimental-sqlite', '-e', "import('node:sqlite').then(() => process.exit(1), () => process.exit(0))"]);
const canHide = probe.status === 0;
for (const id of SQLITE) {
  test(`${id}: the sqlite3 CLI fallback reads the same numbers`, { skip: (!hasCli && 'no sqlite3 CLI') || (!canHide && 'cannot hide node:sqlite') }, async () => {
    const exp = expected(id);
    const home = path.join(FIX, id, 'home');
    const want = numbers(await run(id, home));
    const script = `
      const { makeContext, runCollector, summarizePart } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'scripts', 'lib', 'ctx.mjs')).href)});
      const { ctx } = await makeContext({ year: ${exp.year || 2026}, home: ${JSON.stringify(home)}, env: ${JSON.stringify(exp.env || {})}, platform: ${JSON.stringify(exp.platform || 'darwin')}, log: () => {}, launchers: [] });
      const { res } = await runCollector(${JSON.stringify(id)}, ctx);
      const out = {};
      for (const [v, r] of Object.entries(res.parts || {})) { const s = summarizePart(r); out[v] = { sessions: s.sessions, prompts: s.prompts, assistantTurns: s.assistantTurns, tokens: s.tokens, tools: s.tools }; }
      process.stdout.write(JSON.stringify(out));`;
    const r = spawnSync(process.execPath, ['--no-experimental-sqlite', '--input-type=module', '-e', script], { encoding: 'utf8', maxBuffer: 1 << 26 });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), want);
  });
}

// ---------- 4. session ids for launchers ----------
test('claude: parts carry the session ids seen in transcripts (worker threads) and history.jsonl', async () => {
  const res = await run('claude', path.join(FIX, 'claude', 'home'));
  const ids = new Set(res.parts.direct?.ids || []);
  for (const id of ['sess-a', 'h1', 'h2']) assert.ok(ids.has(id), `ids has ${id}`);
});
