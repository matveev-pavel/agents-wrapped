process.env.TZ = 'Europe/Berlin'; // fixtures were written in this time zone; day and year boundaries depend on it
// Launcher-specific checks on top of plugins.test.mjs (which checks load() counts and collector labels):
//   childSessions — session ids the launcher must flag child: true;
//   agentHomes    — { agent: ["~/relative/dir"] } expected among load().agentHomes;
//   launcherCollect — { agentId: { parts } } the launcher's own collect() returns (conversations no collector found).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeContext, runCollector, summarizePart } from '../scripts/lib/ctx.mjs';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const dirs = fs.readdirSync(FIX).filter(d => {
  const f = path.join(FIX, d, 'expected.json');
  return fs.existsSync(f) && JSON.parse(fs.readFileSync(f, 'utf8')).kind === 'launcher';
});

for (const d of dirs) {
  const exp = JSON.parse(fs.readFileSync(path.join(FIX, d, 'expected.json'), 'utf8'));
  if (!exp.childSessions && !exp.agentHomes && !exp.launcherCollect) continue;
  test(`launcher ${d}: child sessions, agent homes, own collect()`, async () => {
    const home = path.join(FIX, d, 'home');
    const { ctx, launchers } = await makeContext({ year: exp.year || 2026, home, env: exp.env || {}, platform: exp.platform || 'darwin', log: () => {} });
    const l = launchers.find(x => x.id === (exp.id || d));
    assert.ok(l?.data, 'load() returned data');
    for (const sid of exp.childSessions || []) assert.equal(l.data.sessions.get(sid)?.child, true, `child: ${sid}`);
    for (const [sid, ref] of l.data.sessions) if (!(exp.childSessions || []).includes(sid)) assert.ok(!ref.child, `not child: ${sid}`);
    for (const [agent, want] of Object.entries(exp.agentHomes || {})) {
      const got = (l.data.agentHomes?.[agent] || []).map(p => path.relative(home, p).split(path.sep).join('/'));
      for (const w of want) assert.ok(got.includes(w.replace(/^~\//, '')), `agentHomes.${agent} has ${w} (got ${got.join(', ')})`);
    }
    if (exp.launcherCollect) {
      // like wrapped.mjs: collect() runs after the collectors and gets the session ids they found
      const foundSessionIds = new Set();
      for (const cid of Object.keys(exp.collectors || {})) {
        const { res } = await runCollector(cid, ctx);
        for (const p of Object.values(res.parts || {})) for (const sid of p.ids || []) foundSessionIds.add(sid);
      }
      const res = await l.mod.collect({ ...ctx, foundSessionIds });
      const list = Array.isArray(res.agents) && res.agents.length ? res.agents : [res];
      assert.deepEqual(list.map(a => a.agent).sort(), Object.keys(exp.launcherCollect).sort(), 'collect() agents');
      for (const [agent, wantAgent] of Object.entries(exp.launcherCollect)) {
        const got1 = list.find(a => a.agent === agent);
        for (const [v, want] of Object.entries(wantAgent.parts)) {
          assert.ok(got1.parts?.[v], `collect() ${agent} part ${v}`);
          const got = summarizePart(got1.parts[v]);
          for (const k of ['sessions', 'prompts', 'assistantTurns']) if (k in want) assert.equal(got[k], want[k], `collect.${agent}.${v}.${k}`);
          for (const [k, n] of Object.entries(want.tokens || {})) assert.equal(got.tokens[k], n, `collect.${agent}.${v}.tokens.${k}`);
          for (const [k, n] of Object.entries(want.tools || {})) assert.equal(got.tools[k] || 0, n, `collect.${agent}.${v}.tools.${k}`);
          if (want.models) assert.deepEqual(got.models, [...want.models].sort(), `collect.${agent}.${v}.models`);
        }
      }
    }
  });
}

// Unknown versions: each launcher's database exists but holds unrelated tables → load()/collect() must not throw.
test('launchers tolerate databases with unknown layouts', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const os = await import('node:os');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-launchers-'));
  try {
    const AS = path.join(home, 'Library', 'Application Support');
    const files = [
      path.join(home, '.bb', 'bb.db'),
      path.join(home, '.t3', 'userdata', 'statev2.sqlite'),
      path.join(AS, 'orca', 'agent-session-domain.db'),
      path.join(AS, 'orca', 'profiles', 'p1', 'profile-state.db'),
      path.join(AS, 'com.conductor.app', 'conductor.db'),
      path.join(AS, 'ai.bloop.vibe-kanban', 'db.v2.sqlite'),
    ];
    for (const f of files) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      const db = new DatabaseSync(f);
      db.exec('CREATE TABLE something_else (id TEXT); CREATE TABLE threads (id TEXT); CREATE TABLE sessions (id TEXT);');
      db.close();
    }
    const { ctx, launchers } = await makeContext({ year: 2026, home, env: {}, platform: 'darwin', log: () => {}, launchers: ['bb', 't3code', 'orca', 'conductor', 'vibe-kanban'] });
    for (const l of launchers) {
      assert.ok(l.data, `${l.id}: load() returned data`);
      assert.ok(l.data.sessions instanceof Map, `${l.id}: sessions Map`);
      assert.ok(Array.isArray(l.data.notes), `${l.id}: notes`);
      if (l.mod.collect) await assert.doesNotReject(() => l.mod.collect(ctx), `${l.id}: collect()`);
    }
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
