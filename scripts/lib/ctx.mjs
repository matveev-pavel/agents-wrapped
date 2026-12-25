// Builds the ctx every collector and launcher receives, and runs plug-ins safely.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makePaths } from './paths.mjs';
import { Via } from './via.mjs';

const SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const list = dir => fs.readdirSync(path.join(SCRIPTS, dir))
  .filter(f => f.endsWith('.mjs') && !/(worker|legacy|\.test)\./.test(f) && !f.startsWith('_'))
  .map(f => f.replace(/\.mjs$/, ''));
export const collectorIds = () => list('collectors');
export const launcherIds = () => list('launchers');
export const importPlugin = (kind, id) => import(pathToFileURL(path.join(SCRIPTS, kind, id + '.mjs')).href);

// opts: { year, home?, env?, platform?, log?, launchers?: ids|null }
export async function makeContext(opts = {}) {
  const log = opts.log || ((...a) => process.stderr.write(a.join(' ') + '\n'));
  const paths = makePaths({ home: opts.home, env: opts.env, platform: opts.platform });
  const base = { year: opts.year, paths, log };
  const loaded = [];
  for (const id of opts.launchers || launcherIds()) {
    let mod, data = null;
    try {
      mod = await importPlugin('launchers', id);
      data = await mod.load({ ...base, log: (...a) => log(`[${id}]`, ...a) });
    } catch (e) { log(`[${id}] launcher failed: ${e.stack || e.message}`); }
    loaded.push({ id: mod?.id || id, label: mod?.label || id, mod, data });
  }
  const via = new Via(loaded);
  const ctx = {
    ...base, via,
    homes: (agentId, defaults = []) => paths.existing([...[defaults].flat(), ...via.homes(agentId)]),
  };
  return { ctx, launchers: loaded };
}

export async function runCollector(id, ctx) {
  const mod = await importPlugin('collectors', id);
  const res = await mod.collect({ ...ctx, log: (...a) => ctx.log(`[${id}]`, ...a) });
  return { mod, res: res || { parts: {}, notes: [] } };
}

// Short numeric summary of one part ({A, minuteMap}) — used by tests and run-one.
export function summarizePart(r) {
  const A = r.A, tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const rows = Object.values(A.usage || {}).flatMap(Object.entries);
  for (const [, m] of rows) for (const k of Object.keys(tokens)) tokens[k] += m[k] || 0;
  let minutes = 0; for (const v of r.minuteMap || []) minutes += v ? 1 : 0;
  return {
    sessions: A.sessions?.length || 0, prompts: A.prompts || 0, assistantTurns: A.assistantTurns || 0,
    tokens, tools: { ...(A.tools || {}) }, models: [...new Set(rows.map(([id]) => id))].sort(),
    activeMinutes: minutes, days: Object.keys(A.days || {}).length,
  };
}
