#!/usr/bin/env node
// Run one collector (or launcher) and print a summary per via label.
//   node scripts/run-one.mjs codex [--year 2026] [--home <dir>] [--platform darwin|linux|win32]
//   node scripts/run-one.mjs zed --launcher     (an id that is both a collector and a launcher)
import { makeContext, runCollector, summarizePart, launcherIds, importPlugin } from './lib/ctx.mjs';
const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf('--' + n); return i === -1 ? d : argv[i + 1]; };
const id = argv.find((a, i) => !a.startsWith('--') && !(i > 0 && argv[i - 1].startsWith('--')));
if (!id) { console.error('usage: run-one.mjs <collector|launcher id> [--year Y] [--home DIR] [--platform P]'); process.exit(2); }
const year = Number(arg('year', new Date().getFullYear()));
const home = arg('home', undefined), platform = arg('platform', undefined);
const env = home ? {} : undefined; // a fixture home must not see the real environment
const t0 = Date.now();
const { ctx, launchers } = await makeContext({ year, home, env, platform });
for (const l of launchers) if (l.data) console.error(`launcher ${l.id}: ${l.data.sessions?.size || 0} sessions, ${l.data.cwdPrefixes?.length || 0} prefixes`);
const { collectorIds } = await import('./lib/ctx.mjs');
if (argv.includes('--launcher') || (launcherIds().includes(id) && !collectorIds().includes(id))) {
  const l = launchers.find(x => x.id === id);
  console.log(JSON.stringify({ load: l?.data ? { sessions: l.data.sessions?.size || 0, cwdPrefixes: l.data.cwdPrefixes, stats: l.data.stats, notes: l.data.notes } : null }, null, 2));
  const mod = await importPlugin('launchers', id);
  if (mod.collect) { const res = await mod.collect(ctx); for (const [v, r] of Object.entries(res?.parts || {})) console.log(v, JSON.stringify(summarizePart(r))); }
} else {
  const { res } = await runCollector(id, ctx);
  for (const [v, r] of Object.entries(res.parts || {})) console.log(v, JSON.stringify(summarizePart(r), null, 1));
  console.log('coverage', JSON.stringify(res.coverage || null));
  for (const n of res.notes || []) console.log('note:', n);
}
console.error(`done in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
