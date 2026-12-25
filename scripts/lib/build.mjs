// Считает итоговый JSON Wrapped из агрегата { A, minuteMap } (перенесено из upstream/scripts/wrapped.mjs).
import { dayKey, spanMinutes } from './common.mjs';
import { dataDays } from './agg.mjs';
import { modelInfo } from './prices.mjs';

// Numbers add up, lists of numbers add up item by item, objects merge all the way down; flags stay set.
export function mergeAgg(acc, p) {
  for (const [k, v] of Object.entries(p)) {
    if (k === 'sessions' && Array.isArray(v)) acc[k] = (acc[k] || []).concat(v);
    else if (k === 'firstPrompt' && typeof v !== 'number') { if (v && (!acc[k] || v.ts < acc[k].ts)) acc[k] = v; }
    else if (k === 'longestPrompt' && typeof v !== 'number') { if (v && (!acc[k] || v.words > acc[k].words)) acc[k] = v; }
    else if (typeof v === 'number') acc[k] = (acc[k] || 0) + v;
    else if (Array.isArray(v)) acc[k] = v.map((x, i) => (acc[k]?.[i] || 0) + x);
    else if (v && typeof v === 'object') acc[k] = mergeAgg(acc[k] || {}, v);
    else acc[k] ||= v;
  }
  return acc;
}

// Объединить несколько результатов сборщиков в один (для общей страницы bb или «всего по провайдеру»).
export function mergeResults(results) {
  const rs = results.filter(Boolean);
  const A = {}; const minuteMap = new Uint8Array(367 * 1440); const ids = new Set();
  for (const r of rs) {
    for (const id of r.ids || []) ids.add(id);
    mergeAgg(A, JSON.parse(JSON.stringify(r.A)));
    for (let i = 0; i < minuteMap.length; i++) minuteMap[i] |= r.minuteMap[i];
  }
  return { A, minuteMap, extra: {}, ids: [...ids] };
}

// A day has one source. A day taken from the agent's own statistics (A.recorded) drops whatever its logs and its
// launchers hold for it from the journal. parts: every part of one agent.
export function dropRecorded(parts) {
  const days = parts.flatMap(p => Object.keys(p.A.recorded || {}));
  for (const p of parts) for (const day of days) delete p.A.usage[day];
}

// ---------- personality ----------
// Names, taglines and descriptions live in locales (persona.<key>.*). `legacy` is the English name old JSON files stored.
export const ARCHETYPES = [
  { key: 'architect', legacy: 'The Architect', colors: ['#FF6B35', '#FFD23F'] },
  { key: 'owl', legacy: 'The Night Owl', colors: ['#5B2EFF', '#00E5FF'] },
  { key: 'lark', legacy: 'The Early Bird', colors: ['#FFB703', '#FF5D8F'] },
  { key: 'delegator', legacy: 'The Delegator', colors: ['#00C2A8', '#B4FF39'] },
  { key: 'shipper', legacy: 'The Shipper', colors: ['#FF3D71', '#FFC93C'] },
  { key: 'toolsmith', legacy: 'The Toolsmith', colors: ['#7B2FF7', '#F72585'] },
  { key: 'marathoner', legacy: 'The Marathoner', colors: ['#0EAD69', '#3BCEAC'] },
  { key: 'speedrunner', legacy: 'The Speedrunner', colors: ['#FF006E', '#3A86FF'] },
  { key: 'wordsmith', legacy: 'The Wordsmith', colors: ['#E63946', '#F1FAEE'] },
  { key: 'detective', legacy: 'The Detective', colors: ['#2EC4B6', '#CBF3F0'] },
  { key: 'explorer', legacy: 'The Explorer', colors: ['#FB8500', '#8ECAE6'] },
  { key: 'diplomat', legacy: 'The Diplomat', colors: ['#FF8FAB', '#FFE5EC'] },
];
// Peak-hour labels (locales: clock.label.<key>); legacy English labels for old JSON.
export const CLOCK_LABELS = { owl: 'Night Owl', lark: 'Early Bird', morning: 'Morning Builder', afternoon: 'Afternoon Grinder', evening: 'Evening Shipper' };
// Trait bars on the personality slide (locales: persona.trait.<key>); legacy English labels for old JSON.
export const TRAIT_LABELS = { build: 'Builder', night: 'Night owl', delegate: 'Delegator', marathon: 'Marathoner' };

function phi(z) { const t = 1 / (1 + 0.2316419 * Math.abs(z)); const d = 0.3989423 * Math.exp(-z * z / 2); const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))); return z > 0 ? 1 - p : p; }

// "Top N %" for Claude Code: API-price spend per active day on a log-normal curve. The anchor is Anthropic's
// "below $30 for 90% of users"; the spread comes from Jellyfish, Cursor and Viberank data (README, "Top N %").
const TOP_ANCHOR_USD = 30;    // P90, dollars per active day
const TOP_ANCHOR_Z = 1.2816;  // standard normal quantile of 0.9
const TOP_SIGMA = 1.3;        // standard deviation of ln(dollars per active day)
const TOP_STEPS = [0.1, 0.5, 1, 2, 3, 5, 10, 15, 20, 25, 30, 40, 50]; // nothing finer than 0.1 %: the data can't tell
export function topPercent(perDay) {
  if (!(perDay > 0)) return null;
  const above = (1 - phi(TOP_ANCHOR_Z + Math.log(perDay / TOP_ANCHOR_USD) / TOP_SIGMA)) * 100;
  return TOP_STEPS.find(step => above <= step) ?? null;
}

// opts: { year, brand, product, name, benchmark (Claude Code only), logsFrom (first day from which the logs are
//         complete, null = the whole year), notes: [], private: true — drop the first prompt's text, project names }
// The result holds keys and numbers only (useCases[].key, clock.labelKey, personality.key…); slide text comes from locales.
export function buildData({ A: A0, minuteMap: wall, extra }, opts) {
  const YEAR = opts.year;
  const A = JSON.parse(JSON.stringify(A0));
  A.hours ||= new Array(24).fill(0); A.weekdays ||= new Array(7).fill(0);
  A.prompts ||= 0; A.sessions ||= []; A.days ||= {}; A.usage ||= {}; A.recorded ||= {};
  const logsFrom = opts.logsFrom || null;

  // токены и стоимость: всё — суммы по журналу (A.usage) и дням из статистики (A.recorded), диапазонами [low, high]
  const range = () => ({ low: 0, high: 0 });
  const add = (to, [low, high]) => { to.low += low; to.high += high; };
  const rounded = r => ({ low: Math.round(r.low), high: Math.round(r.high) });
  const months = {}, month = k => (months[k.slice(0, 7)] ||= { days: 0, prompts: 0, tokens: range(), hours: 0 });
  const modelRows = {}, tokens = range(), usd = range(), unpriced = { tokens: 0, models: new Set() };
  const count = (day, id, tok, cost, msgs, noPrice) => {
    const info = modelInfo(id);
    const r = (modelRows[info.name] ||= { name: info.name, family: info.family, msgs: 0, tokens: 0, usd: 0, ids: new Set() });
    r.msgs += msgs; r.tokens += (tok[0] + tok[1]) / 2; r.usd += (cost[0] + cost[1]) / 2; r.ids.add(id);
    add(tokens, tok); add(usd, cost); add(month(day).tokens, tok);
    if (noPrice) { unpriced.tokens += noPrice; unpriced.models.add(info.name); }
  };
  let logUsd = 0; const logDays = new Set(); // spend per day comes only from days with complete logs
  for (const [day, byModel] of Object.entries(A.usage)) {
    for (const [id, m] of Object.entries(byModel)) {
      const n = m.input + m.output + m.cacheRead + m.cacheWrite;
      count(day, id, [n, n], [m.usd, m.usd], m.msgs, m.unpriced);
      if ((n || m.usd) && (!logsFrom || day >= logsFrom)) { logUsd += m.usd; logDays.add(day); }
    }
  }
  for (const [day, byModel] of Object.entries(A.recorded)) {
    for (const [id, r] of Object.entries(byModel)) count(day, id, r.tokens, r.usd, 0, modelInfo(id).price ? 0 : Math.round((r.tokens[0] + r.tokens[1]) / 2));
  }
  const byTokens = tokens.high > 0;
  const measure = r => (byTokens ? r.tokens : r.msgs);
  const measured = Object.values(modelRows).reduce((a, r) => a + measure(r), 0) || 1;
  const models = Object.values(modelRows).filter(r => r.msgs || r.tokens).sort((a, b) => measure(b) - measure(a))
    .map(r => ({ ...r, tokens: Math.round(r.tokens), usd: Math.round(r.usd), ids: [...r.ids], share: measure(r) / measured }));

  // дни, серии, время
  const activeDayKeys = Object.keys(A.days).filter(k => A.days[k].prompts || A.days[k].stats).sort();
  let longest = 0, run = 0, prev = null, longestEnd = null;
  for (const k of activeDayKeys) {
    const d = new Date(k + 'T12:00:00');
    run = prev && Math.round((d - prev) / 864e5) === 1 ? run + 1 : 1;
    if (run > longest) { longest = run; longestEnd = k; }
    prev = d;
  }
  let wallMinutes = 0; const wallByDay = {};
  const Y0 = new Date(YEAR, 0, 1).getTime();
  for (let i = 0; i < wall.length; i++) if (wall[i]) { wallMinutes++; const k = dayKey(new Date(Y0 + i * 60000)); wallByDay[k] = (wallByDay[k] || 0) + 1; }
  const biggest = activeDayKeys.reduce((b, k) => (A.days[k].prompts > (A.days[b]?.prompts || 0) ? k : b), null);
  const sessionsMain = A.sessions.filter(s => s.prompts > 0);
  const longestRun = sessionsMain.reduce((b, s) => (s.run?.ms > (b?.ms || 0) ? s.run : b), null);
  const sortedLens = sessionsMain.map(s => spanMinutes(s.spans || [])).sort((a, b) => a - b);
  const medianSession = sortedLens.length ? sortedLens[Math.floor(sortedLens.length / 2)] : 0;

  // проекты, жанры, тулы
  const projMap = {};
  for (const s of sessionsMain) {
    const name = s.project || '';
    const p = (projMap[name] ||= { name, spans: [], sessions: 0, prompts: 0 });
    p.spans.push(...(s.spans || [])); p.sessions++; p.prompts += s.prompts;
  }
  // hours of a project: the union of its sessions' stretches
  const projects = Object.values(projMap).map(p => ({ ...p, minutes: spanMinutes(p.spans) })).sort((a, b) => b.minutes - a.minutes || b.prompts - a.prompts);
  const caseMap = {};
  for (const s of sessionsMain) { const k = s.cat || 'other'; const c = (caseMap[k] ||= { key: k, sessions: 0, prompts: 0 }); c.sessions++; c.prompts += s.prompts; }
  const caseTotal = sessionsMain.reduce((a, s) => a + s.prompts, 0) || 1;
  const useCases = Object.values(caseMap).sort((a, b) => b.prompts - a.prompts).map(c => ({ ...c, share: c.prompts / caseTotal }));
  const top = (o, n = 10) => Object.entries(o || {}).sort((a, b) => b[1] - a[1]).slice(0, n).map(([name, count]) => ({ name, count }));
  const toolTotal = Object.values(A.tools || {}).reduce((a, b) => a + b, 0);
  const langTotal = Object.values(A.langs || {}).reduce((a, b) => a + b, 0) || 1;
  const langs = top(A.langs, 8).map(l => ({ ...l, share: l.count / langTotal }));

  // перцентиль — только для Claude Code (см. topPercent)
  const perDay = logUsd / (logDays.size || 1);
  const topPct = opts.benchmark ? topPercent(perDay) : null;

  // личность
  const T = A.tools || {};
  const builds = (T.Edit || 0) + (T.Write || 0) + (T.MultiEdit || 0) + (T.NotebookEdit || 0);
  const reads = (T.Read || 0) + (T.Grep || 0) + (T.Glob || 0) + (T.WebFetch || 0) + (T.WebSearch || 0) + (T.LS || 0);
  const hoursTotal = A.hours.reduce((a, b) => a + b, 0) || 1;
  const share = (from, to) => { let n = 0; for (let h = from; h !== to; h = (h + 1) % 24) n += A.hours[h]; return n / hoursTotal; };
  const sessionsN = Math.max(1, sessionsMain.length);
  const activeDaysN = Math.max(1, activeDayKeys.length);
  const clamp = x => Math.max(0, Math.min(1, x));
  const caseShare = key => (caseMap[key]?.prompts || 0) / caseTotal;
  const traits = {
    build: builds / Math.max(1, builds + reads), night: share(21, 4), early: share(5, 10),
    delegate: clamp((A.subagentsSpawned || 0) / sessionsN / 3), marathon: clamp(medianSession / 90),
    polite: clamp(((A.please || 0) + (A.thanks || 0)) / Math.max(1, A.prompts) / 0.25),
    toolsmith: clamp((((T.Skill || 0) + (T.MCP || 0)) / Math.max(1, toolTotal)) / 0.08 + (A.slashPrompts || 0) / Math.max(1, A.prompts) * 2),
    shipper: clamp((A.gitCommits || 0) / activeDaysN / 3), research: reads / Math.max(1, builds + reads),
    variety: clamp(projects.length / 25), speed: clamp(sessionsN / activeDaysN / 8),
  };
  const scores = {
    architect: traits.build * 0.6 + traits.marathon * 0.4, owl: traits.night * 1.6, lark: traits.early * 1.4,
    delegator: traits.delegate * 1.1, shipper: traits.shipper, toolsmith: traits.toolsmith * 0.9, marathoner: traits.marathon * 0.85,
    speedrunner: (1 - traits.marathon) * 0.45 + traits.speed * 0.45, wordsmith: caseShare('writing') * 1.8,
    detective: caseShare('bugs') * 1.8 + traits.research * 0.15, explorer: traits.variety * 0.6 + traits.research * 0.3,
    diplomat: traits.polite * 0.8,
  };
  const arch = ARCHETYPES.map(a => ({ ...a, score: scores[a.key] }));
  const persona = arch.reduce((b, a) => (a.score > b.score ? a : b));
  const runnerUp = arch.filter(a => a !== persona).reduce((b, a) => (a.score > b.score ? a : b));
  const meanHour = A.hours.reduce((a, n, h) => a + n * h, 0) / hoursTotal;
  const code = [traits.build >= 0.3 ? 'B' : 'R', (A.subagentsSpawned || 0) / sessionsN >= 0.5 ? 'D' : 'S',
    traits.night > traits.early || meanHour >= 15 ? 'O' : 'L', medianSession >= 20 ? 'M' : 'Q'].join('');

  const heat = {};
  for (const k of activeDayKeys) heat[k] = A.days[k].prompts || 1;
  const peakHour = A.hours.indexOf(Math.max(...A.hours));
  const clockKey = peakHour >= 21 || peakHour < 4 ? 'owl' : peakHour < 10 ? 'lark' : peakHour < 13 ? 'morning' : peakHour < 18 ? 'afternoon' : 'evening';
  const priv = !!opts.private;
  const projRow = p => ({ name: priv ? null : p.name || null, hours: Math.round(p.minutes / 6) / 10, sessions: p.sessions, prompts: p.prompts });
  const seenDays = dataDays([{ A }]);
  for (const k of activeDayKeys) { month(k).days++; month(k).prompts += A.days[k].prompts; }
  // hours of every day with activity, also of days with tool calls only: the months add up to activeHours
  for (const [k, minutes] of Object.entries(wallByDay)) month(k).hours += minutes / 60;
  for (const r of Object.values(months)) { r.hours = Math.round(r.hours * 10) / 10; r.tokens = rounded(r.tokens); }

  return {
    version: 3, year: YEAR, name: opts.name, generatedAt: new Date().toISOString(),
    brand: opts.brand, product: opts.product || opts.brand, sourceId: opts.sourceId, origin: opts.origin || null,
    notes: opts.notes || [],
    coverage: { firstDay: seenDays[0] || null, lastDay: seenDays.at(-1) || null },
    partialMonths: Array.from({ length: 12 }, (_, i) => !!logsFrom && `${YEAR}-${String(i + 1).padStart(2, '0')}-01` < logsFrom),
    totals: {
      sessions: A.sessions.length, prompts: A.prompts,
      activeHours: Math.round(wallMinutes / 60), minutes: wallMinutes,
      activeDays: activeDayKeys.length, longestStreak: longest, streakEnd: longestEnd,
      tokens: rounded(tokens), claudeWords: A.claudeWords || 0, linesWritten: A.linesWritten || 0,
      subagents: A.subagentsSpawned || 0, commits: A.gitCommits || 0, toolCalls: toolTotal, projects: projects.length,
      medianSessionMin: medianSession, chats: 0, codeSessions: sessionsMain.length,
    },
    chat: null,
    value: { usd: rounded(usd), perActiveDay: Math.round(perDay * 100) / 100, topPct, topFrom: logsFrom, benchmark: opts.benchmark ? 'anthropic-claude-code' : null },
    unpriced: { tokens: unpriced.tokens, models: [...unpriced.models] },
    models: models.slice(0, 6), allModels: models, modelsBy: byTokens ? 'tokens' : 'replies',
    projects: projects.slice(0, 5).map(projRow),
    allProjects: projects.slice(0, 30).map(projRow),
    skills: top(A.skills, 5), slash: top(A.slash, 5), tools: top(A.tools, 8),
    mcp: top(Object.fromEntries(Object.entries(A.mcp || {}).filter(([k]) => !/^[0-9a-f]{8}-[0-9a-f]{4}/i.test(k))), 5), agentTypes: top(A.agentTypes, 5),
    langs, useCases,
    clock: { hours: A.hours, peakHour, labelKey: clockKey }, weekdays: A.weekdays,
    heat,
    monthly: months,
    biggestDay: biggest ? { date: biggest, prompts: A.days[biggest].prompts, hours: Math.round((wallByDay[biggest] || 0) / 6) / 10, sessions: A.days[biggest].sessions } : null,
    longestRun: longestRun?.ms >= 60000 ? { minutes: Math.round(longestRun.ms / 60000), date: dayKey(new Date(longestRun.ts)) } : null,
    receipts: {
      absolutelyRight: A.absolutelyRight || 0, greatQuestion: A.greatQuestion || 0, please: A.please || 0, thanks: A.thanks || 0,
      sorry: A.sorry || 0, swears: A.swears || 0, pushback: A.pushback || 0, interrupts: A.interrupts || 0, allCaps: A.allCaps || 0,
      questions: A.questions || 0, wow: A.wow || 0,
    },
    firstPrompt: A.firstPrompt && !priv ? { date: dayKey(new Date(A.firstPrompt.ts)), text: A.firstPrompt.text, project: A.firstPrompt.project || null } : null,
    entrypoints: A.entrypoints || {},
    personality: { key: persona.key, colors: persona.colors, runnerUp: runnerUp.key, code,
      traits: [{ key: 'build', value: traits.build }, { key: 'night', value: traits.night }, { key: 'delegate', value: traits.delegate }, { key: 'marathon', value: traits.marathon }] },
    extra: priv ? {} : extra || {},
    private: priv,
  };
}
