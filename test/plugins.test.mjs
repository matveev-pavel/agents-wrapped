process.env.TZ = 'Europe/Berlin'; // fixtures were written in this time zone; day and year boundaries depend on it
// Runs every plug-in against its synthetic fixture home (test/fixtures/<id>/) and compares with expected.json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeContext, runCollector, summarizePart } from '../scripts/lib/ctx.mjs';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const dirs = fs.existsSync(FIX) ? fs.readdirSync(FIX).filter(d => fs.existsSync(path.join(FIX, d, 'expected.json'))) : [];

function checkPart(name, got, want) {
  for (const k of ['sessions', 'prompts', 'assistantTurns']) if (k in want) assert.equal(got[k], want[k], `${name}.${k}`);
  for (const [k, v] of Object.entries(want.tokens || {})) assert.equal(got.tokens[k], v, `${name}.tokens.${k}`);
  for (const [k, v] of Object.entries(want.tools || {})) assert.equal(got.tools[k] || 0, v, `${name}.tools.${k}`);
  if (want.models) assert.deepEqual(got.models, [...want.models].sort(), `${name}.models`);
}

for (const d of dirs) {
  test(`fixture ${d}`, async () => {
    const exp = JSON.parse(fs.readFileSync(path.join(FIX, d, 'expected.json'), 'utf8'));
    const home = path.join(FIX, d, 'home');
    const { ctx, launchers } = await makeContext({ year: exp.year || 2026, home, env: exp.env || {}, platform: exp.platform || 'darwin', log: () => {} });
    const id = exp.id || d;
    if (exp.kind === 'launcher') {
      const l = launchers.find(x => x.id === id);
      assert.ok(l?.data, `launcher ${id} returned data`);
      if (exp.load?.sessions != null) assert.equal(l.data.sessions?.size || 0, exp.load.sessions, 'load.sessions');
      if (exp.load?.cwdPrefixes != null) assert.equal(l.data.cwdPrefixes?.length || 0, exp.load.cwdPrefixes, 'load.cwdPrefixes');
      for (const [k, v] of Object.entries(exp.load?.stats || {})) assert.deepEqual(l.data.stats?.[k], v, `load.stats.${k}`);
    }
    const collectors = exp.kind === 'launcher' ? (exp.collectors || {}) : { [id]: exp };
    for (const [cid, want] of Object.entries(collectors)) {
      const { res } = await runCollector(cid, ctx);
      const vias = Object.keys(want.parts || {});
      for (const v of vias) {
        assert.ok(res.parts?.[v], `${cid}: part ${v} present (got ${Object.keys(res.parts || {}).join(',') || 'none'})`);
        checkPart(`${cid}.${v}`, summarizePart(res.parts[v]), want.parts[v]);
      }
      if (want.onlyParts) assert.deepEqual(Object.keys(res.parts || {}).sort(), [...vias].sort(), `${cid}: no other parts`);
    }
  });
}

test('paths resolve per platform', async () => {
  const { makePaths } = await import('../scripts/lib/paths.mjs');
  const mac = makePaths({ home: '/h', env: {}, platform: 'darwin' });
  assert.equal(mac.appSupport, path.join('/h', 'Library', 'Application Support'));
  const lin = makePaths({ home: '/h', env: { XDG_CONFIG_HOME: '/x' }, platform: 'linux' });
  assert.equal(lin.appSupport, '/x');
  const win = makePaths({ home: 'C:/h', env: { APPDATA: 'C:/h/AppData/Roaming' }, platform: 'win32' });
  assert.equal(win.appSupport, 'C:/h/AppData/Roaming');
});
