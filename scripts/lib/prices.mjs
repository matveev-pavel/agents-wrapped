// Public API list prices, USD per 1M tokens. One table: data/prices.json plus optional fragments data/prices.d/*.json
// (same shape, merged in name order):
//   { "models": [ { "id": "gpt-6.2-sol", "aliases": [], "name": "GPT-6.2 Sol", "family": "gpt",
//                   "price": [input, output, cacheRead, cacheWrite], "write1h": cache write kept for an hour,
//                   "long": { "over": prompt tokens, "price": […], "write1h": … }, "source": "https://…", "checked": "…" } ] }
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

// Claude ids are written many ways ("claude-3-5-sonnet", "claude-opus-5-5-high"): read family and version from them.
// Only a known effort/mode tag may follow the version: "claude-sonnet-4-5-local" is another model and stays unpriced.
const OK_SUFFIX = /^(-(high|medium|low|max|xhigh|minimal|thinking|fast))*$/;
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

// The table row of a model id, or what can be told from the id alone (no price).
function row(id) {
  if (!table) loadPrices();
  const k = normModel(id), c = !table.map.has(k) && prettyClaude(k);
  const hit = table.map.get(k) || (c && c.exact && table.map.get(`claude-${c.family}-${c.ver.replace('.', '-')}`));
  return hit || (c ? { name: c.name, family: c.family } : { name: id || 'unknown', family: 'other' });
}

// → { name, family, price: [in,out,cacheRead,cacheWrite] | null }
export function modelInfo(id) {
  const r = row(id);
  return { name: r.name || id, family: r.family || 'other', price: r.price || null };
}

// Cost of one usage record in dollars, or null for a model without a price.
//   u = { input (uncached), output, cacheRead, cacheWrite, cacheWrite1h (part of cacheWrite kept for an hour),
//         context (prompt length of this one request; leave out for totals of several requests) }
export function requestCost(model, u) {
  const r = row(model);
  if (!r.price) return null;
  const tier = r.long && u.context > r.long.over ? r.long : r;
  const [input, output, cacheRead, cacheWrite = 0] = tier.price;
  const hour = Math.min(u.cacheWrite1h || 0, u.cacheWrite || 0);
  return ((u.input || 0) * input + (u.output || 0) * output + (u.cacheRead || 0) * cacheRead
    + ((u.cacheWrite || 0) - hour) * cacheWrite + hour * (tier.write1h ?? cacheWrite)) / 1e6;
}

export function pricesMeta() { if (!table) loadPrices(); return table.meta; }
