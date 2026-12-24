// "Top N %": the curve behind the slide and when buildData fills it in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { topPercent, buildData } from '../scripts/lib/build.mjs';
import { newAgg } from '../scripts/lib/common.mjs';

test('topPercent: known points', () => {
  assert.equal(topPercent(30), 10);
  assert.equal(topPercent(98.88), 2, 'the demo data in the template');
  assert.equal(topPercent(183), 0.5);
  assert.equal(topPercent(400), 0.1);
  assert.equal(topPercent(100000), 0.1, 'nothing finer than 0.1 %');
  assert.equal(topPercent(5), null, 'below the median there is no slide');
  for (const bad of [0, -1, NaN, undefined]) assert.equal(topPercent(bad), null, String(bad));
});

test('topPercent: spending more never gives a worse place', () => {
  let prev = Infinity;
  for (let perDay = 0.5; perDay < 2000; perDay *= 1.05) {
    const top = topPercent(perDay) ?? Infinity;
    assert.ok(top <= prev, `$${perDay.toFixed(2)}: ${top} after ${prev}`);
    prev = top;
  }
});

test('buildData sets topPct only with benchmark: true', () => {
  const A = newAgg();
  A.models['claude-sonnet-5-5'] = { msgs: 1, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, usd: 183 };
  A.days['2026-03-02'] = { prompts: 1, msgs: 1, minutes: 1, tokens: 1, sessions: 1 };
  const build = benchmark => buildData({ A, minuteMap: new Uint8Array(367 * 1440) }, { year: 2026, brand: 'Claude Code', benchmark }).value;
  assert.deepEqual([build(true).perActiveDay, build(true).topPct], [183, 0.5]);
  assert.equal(build(false).topPct, null);
  assert.equal(build(undefined).topPct, null);
});
