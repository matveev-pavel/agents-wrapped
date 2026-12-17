process.env.TZ = 'Europe/Berlin'; // fixtures were written in this time zone; day and year boundaries depend on it
// End-to-end check of the `zed` launcher label: a Codex session started from Zed (session id in Zed's sidebar_threads)
// must land in the codex collector's `zed` part, another Codex session in `direct`.
// Skipped until scripts/collectors/codex.mjs is ported to contract v2 (Split).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeContext, runCollector, summarizePart } from '../scripts/lib/ctx.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIX = path.join(ROOT, 'test', 'fixtures', 'zed');
const ported = /\bSplit\b/.test(fs.readFileSync(path.join(ROOT, 'scripts', 'collectors', 'codex.mjs'), 'utf8'));

test('zed launcher labels Codex sessions started from Zed', { skip: !ported && 'codex collector not ported to Split yet' }, async () => {
  const exp = JSON.parse(fs.readFileSync(path.join(FIX, 'expected.json'), 'utf8')).codexViaZed;
  const { ctx } = await makeContext({ year: 2026, home: path.join(FIX, 'home'), env: {}, platform: 'darwin', log: () => {}, launchers: ['zed'] });
  const { res } = await runCollector('codex', ctx);
  assert.deepEqual(Object.keys(res.parts || {}).sort(), Object.keys(exp.parts).sort());
  for (const [v, want] of Object.entries(exp.parts)) {
    const got = summarizePart(res.parts[v]);
    for (const [k, n] of Object.entries(want)) assert.equal(got[k], n, `codex.${v}.${k}`);
  }
});
