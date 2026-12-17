process.env.TZ = 'Europe/Berlin'; // fixtures were written in this time zone; day and year boundaries depend on it
// Regression checks for the sixth review round (claude history text, codex .zst copies). Each test fails on the code before it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { makeContext, runCollector } from '../scripts/lib/ctx.mjs';
import { pickCopy } from '../scripts/collectors/codex.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aw-review6-'));
const jsonl = rows => rows.map(r => JSON.stringify(r)).join('\n') + '\n';
const iso = ms => new Date(ms).toISOString();

test('claude: two prompts sharing their first 40 characters do not stand in for each other; a shortened line matches by its beginning', async () => {
  const dir = tmp();
  try {
    const T = Date.UTC(2026, 4, 5, 10), CWD = '/Users/alice/p';
    const STAGING = 'Deploy the new release candidate build to staging and run the smoke tests';
    const PROD = 'Deploy the new release candidate build to production after the staging checks pass';
    const base = { cwd: CWD, sessionId: 's1', version: '3.1.0', entrypoint: 'cli' };
    const proj = path.join(dir, '.claude', 'projects', '-Users-alice-p');
    fs.mkdirSync(proj, { recursive: true });
    const user = (ms, text, uuid) => ({ type: 'user', ...base, timestamp: iso(ms), uuid, message: { role: 'user', content: text } });
    const asst = (ms, uuid) => ({ type: 'assistant', ...base, timestamp: iso(ms), uuid, message: { id: uuid, model: 'claude-sonnet-5-5', role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } } });
    fs.writeFileSync(path.join(proj, 's1.jsonl'), jsonl([
      user(T + 3000, PROD, 'u1'), asst(T + 8000, 'a1'),
      user(T + 600000, 'Summarize the logs\n' + 'x'.repeat(50), 'u2'), asst(T + 605000, 'a2'),
    ]));
    fs.writeFileSync(path.join(dir, '.claude', 'history.jsonl'), jsonl([
      { display: STAGING, pastedContents: {}, timestamp: T, project: CWD, sessionId: 's1' },          // lost from the transcript
      { display: PROD, pastedContents: {}, timestamp: T + 3000, project: CWD, sessionId: 's1' },
      { display: 'Summarize the logs [Pasted text #1 +3 lines]', pastedContents: {}, timestamp: T + 600000, project: CWD, sessionId: 's1' },
    ]));
    const { ctx } = await makeContext({ year: 2026, home: dir, env: {}, platform: 'darwin', log: () => {}, launchers: [] });
    const A = (await runCollector('claude', ctx)).res.parts.direct.A;
    assert.equal(A.prompts, 3, 'the staging prompt is added once; production and the pasted one are matched');
    assert.match(A.firstPrompt.text, /staging and run/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('codex: of two .zst copies with as many readable records, the whole one wins over a newer one cut in its second frame', () => {
  const dir = tmp();
  try {
    const one = zlib.zstdCompressSync(Buffer.from('{"a":1}\n'.repeat(50)));
    const two = zlib.zstdCompressSync(Buffer.from(Array.from({ length: 200 }, (_, i) => JSON.stringify({ i, r: (i * 7919) % 104729 })).join('\n') + '\n'));
    const whole = path.join(dir, 'archived', 'rollout-x.jsonl.zst'), cut = path.join(dir, 'sessions', 'rollout-x.jsonl.zst');
    fs.mkdirSync(path.dirname(whole)); fs.mkdirSync(path.dirname(cut));
    fs.writeFileSync(whole, Buffer.concat([one, two]));
    fs.writeFileSync(cut, Buffer.concat([one, two.subarray(0, two.length >> 1)]));
    // Node's decoder reads both as the first frame only: the same records, both "ok"
    const read = [{ copy: { file: cut, mtime: 2000 }, result: { records: 50, ok: true } }, { copy: { file: whole, mtime: 1000 }, result: { records: 50, ok: true } }];
    assert.equal(pickCopy(read).copy.file, whole);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
