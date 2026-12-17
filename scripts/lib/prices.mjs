// Public API list prices, USD per 1M tokens: [input, output, cacheRead, cacheWrite].
// One table: data/prices.json plus optional fragments data/prices.d/*.json (same shape, merged in name order).
// Shape: { "models": [ { "id": "gpt-6.2-sol", "aliases": ["..."], "name": "GPT-6.2 Sol", "family": "gpt",
//                        "price": [2, 10, 0.1, 2.5], "source": "https://...", "checked": "2026-12-17" } ] }
// Models without a public price stay unpriced: their tokens are counted, their cost is not (the page says so).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);

// Normalize a model id as logged by any tool: provider prefixes, date suffixes, context tags, case.
export function normModel(id) {
  return String(id || '').trim().toLowerCase()
    .replace(/^(models\/|[\w.-]+\/)+/, '')          // openai/gpt-..., anthropic/claude-..., models/gemini-...
    .replace(/\[[^\]]*\]$/, '')                      // claude-opus-5-5[1m]
    .replace(/[-@](\d{8}|\d{4}-\d{2}-\d{2})$/, '')   // -20261001, -2026-10-01, @20261001
    .replace(/-(latest|preview)$/, '');
}

let table = null;
export function loadPrices(dir = path.join(ROOT, 'data')) {
  const files = [path.join(dir, 'prices.json')];
  try { for (const f of fs.readdirSync(path.join(dir, 'prices.d')).sort()) if (f.endsWith('.json')) files.push(path.join(dir, 'prices.d', f)); } catch {}
  const map = new Map(), meta = { files: [], updated: null };
  for (const f of files) {
    let j; try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
    meta.files.push(path.relative(ROOT, f));
    if (j.updated && (!meta.updated || j.updated > meta.updated)) meta.updated = j.updated;
    for (const m of j.models || []) for (const k of [m.id, ...(m.aliases || [])]) if (k) map.set(normModel(k), m);
  }
  table = { map, meta };
  return table;
}

// Claude ids follow a pattern, so prices are computed instead of listed one by one.
// Claude ids follow a pattern, so prices are computed instead of listed one by one — but only for versions that
// exist (checked 2026-12-17) and only when nothing but a known suffix follows the version. "claude-opus-4-10",
// "claude-sonnet-4-5-local" or a future model stay unpriced instead of inheriting a neighbour's price.
const CLAUDE_KNOWN = {
  opus: ['3', '4', '4.1', '4.5', '4.6', '4.7', '4.8', '5', '5.5'],
  sonnet: ['3', '3.5', '3.7', '4', '4.5', '4.6', '5', '5.5'],
  haiku: ['3', '3.5', '4.5', '5', '5.5'],
  fable: ['5', '5.1', '5.2'],
  mythos: ['5', '5.1', '5.2'],
};
const OK_SUFFIX = /^(-(high|medium|low|max|xhigh|minimal|thinking|fast))*$/; // effort/mode tags only; no free-form revisions
export function prettyClaude(id) {
  const s = normModel(id).replace(/^claude-/, '');
  let fam, ver, rest;
  let m = s.match(/^(opus|sonnet|haiku|fable|mythos)-(\d+)(?:[-.](\d{1,2})(?=-|$))?(.*)$/);
  if (m) { fam = m[1]; ver = m[2] + (m[3] ? '.' + m[3] : ''); rest = m[4]; }
  else {
    m = s.match(/^(\d+)(?:[-.](\d))?-(opus|sonnet|haiku)(.*)$/);
    if (!m) return null;
    fam = m[3]; ver = m[1] + (m[2] ? '.' + m[2] : ''); rest = m[4];
  }
  return { family: fam, ver, name: `${cap(fam)} ${ver}`, exact: OK_SUFFIX.test(rest) };
}
export function claudePrice(family, ver) {
  const v = String(ver);
  if (!CLAUDE_KNOWN[family]?.includes(v)) return null;
  const n = Number(v);
  let p;
  switch (family) {
    case 'fable': case 'mythos': p = n >= 5.2 ? [8, 40, 0.2] : n >= 5.1 ? [10, 50, 0.25] : [10, 50, 1]; break;
    case 'opus': p = n >= 5.5 ? [4, 20, 0.2] : n >= 4.5 ? [5, 25, 0.5] : [15, 75, 1.5]; break;
    case 'sonnet': p = n >= 5.5 ? [2, 10, 0.1] : n >= 5 ? [2, 10, 0.2] : [3, 15, 0.3]; break;
    case 'haiku': p = n >= 5.5 ? [0.1, 0.5, 0.01] : n >= 4.5 ? [1, 5, 0.1] : n >= 3.5 ? [0.8, 4, 0.08] : [0.25, 1.25, 0.03]; break;
    default: return null;
  }
  return [p[0], p[1], p[2], p[0] * 1.25];
}

// → { name, family, price: [in,out,cacheRead,cacheWrite] | null }
export function modelInfo(id) {
  if (!table) loadPrices();
  const k = normModel(id);
  const hit = table.map.get(k);
  if (hit) return { name: hit.name || id, family: hit.family || 'other', price: hit.price || null };
  const c = prettyClaude(k);
  if (c) return { name: c.name, family: c.family, price: c.exact ? claudePrice(c.family, c.ver) : null };
  return { name: id || 'unknown', family: 'other', price: null };
}

export function pricesMeta() { if (!table) loadPrices(); return table.meta; }
