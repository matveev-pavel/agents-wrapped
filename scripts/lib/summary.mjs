// index.html for --per-agent: links to every page plus a small table (agent, hours, prompts, tokens, value, where).
import fs from 'node:fs';
import path from 'node:path';

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function writeIndex({ year, out, pages, where, lineup, locale }) {
  const dict = locale?.dict || {};
  const t = (k, d) => { const v = k.split('.').reduce((o, p) => (o && typeof o === 'object' ? o[p] : undefined), dict); return typeof v === 'string' ? v : d; };
  const lang = locale?.lang || 'en';
  const nf = new Intl.NumberFormat(lang);
  // tokens and value come as { low, high }: a range only when the ends differ
  const range = (r, one, style) => r.high > r.low ? new Intl.NumberFormat(lang, { notation: 'compact', ...style }).formatRange(r.low, r.high) : one.format(r.low);
  const usd = r => range(r, new Intl.NumberFormat(lang, { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }), { style: 'currency', currency: 'USD' });
  const tok = r => range(r, new Intl.NumberFormat(lang, { notation: 'compact', maximumFractionDigits: 1 }));
  const pageOf = id => pages.find(p => p.slug === `${id}-${year}`);
  const rows = lineup.map(r => `<tr><td>${pageOf(r.id) ? `<a href="${esc(path.basename(pageOf(r.id).htmlPath))}">${esc(r.product)}</a>` : esc(r.product)}</td>`
    + `<td>${nf.format(r.hours)}</td><td>${nf.format(r.prompts)}</td><td>${tok(r.tokens)}</td><td>${usd(r.usd)}</td>`
    + `<td>${Object.entries(r.via).map(([v, h]) => `${esc(v === 'direct' ? t('index.direct', 'direct') : v)} ${nf.format(h)}`).join(' · ')}</td></tr>`).join('\n');
  const whereRows = where.map(w => `<li>${esc(w.label || t('index.direct', 'direct'))}: ${nf.format(w.hours)} h (${Math.round(w.share * 100)}%)</li>`).join('');
  const html = `<!doctype html><html lang="${esc(lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(t('index.title', 'Your year with AI agents'))} ${year}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:980px;margin:40px auto;padding:0 20px;color:#161412;background:#FFF6EA}
table{border-collapse:collapse;width:100%}td,th{padding:8px 10px;border-bottom:1px solid #e6dccb;text-align:left}td:not(:first-child){font-variant-numeric:tabular-nums}
a{color:#E2653A}h1{font-size:28px}.big{display:inline-block;padding:12px 18px;background:#161412;color:#FFF6EA;border-radius:10px;text-decoration:none}</style></head>
<body><h1>${esc(t('index.title', 'Your year with AI agents'))} ${year}</h1>
<p><a class="big" href="${esc(path.basename(pages[0].htmlPath))}">${esc(t('index.open', 'Open the Wrapped'))} →</a></p>
<h2>${esc(t('index.agents', 'Agents'))}</h2>
<table><tr><th>${esc(t('index.agent', 'Agent'))}</th><th>${esc(t('index.hours', 'Hours'))}</th><th>${esc(t('index.prompts', 'Prompts'))}</th><th>${esc(t('index.tokens', 'Tokens'))}</th><th>${esc(t('index.value', 'API value'))}</th><th>${esc(t('index.where', 'Where'))}</th></tr>
${rows}</table>
<h2>${esc(t('index.whereTitle', 'Where the work happened'))}</h2><ul>${whereRows}</ul>
</body></html>`;
  const file = path.join(out, 'index.html');
  fs.writeFileSync(file, html);
  return file;
}
