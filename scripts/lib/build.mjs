// Считает итоговый JSON Wrapped из агрегата { A, minuteMap } (перенесено из upstream/scripts/wrapped.mjs).
import { dayKey, LEGACY_CATEGORY_KEYS } from './common.mjs';

export function mergeAgg(acc, p) {
  for (const [k, v] of Object.entries(p)) {
    if (typeof v === 'number') acc[k] = (acc[k] || 0) + v;
    else if (Array.isArray(v) && k === 'sessions') acc[k] = (acc[k] || []).concat(v);
    else if (Array.isArray(v)) acc[k] = (acc[k] || new Array(v.length).fill(0)).map((x, i) => x + v[i]);
    else if (k === 'firstPrompt') { if (v && (!acc[k] || v.ts < acc[k].ts)) acc[k] = v; }
    else if (k === 'longestPrompt') { if (v && (!acc[k] || v.words > acc[k].words)) acc[k] = v; }
    else if (v && typeof v === 'object') {
      acc[k] ||= {};
      for (const [kk, vv] of Object.entries(v)) {
        if (typeof vv === 'number') acc[k][kk] = (acc[k][kk] || 0) + vv;
        else if (vv && typeof vv === 'object') { const t = (acc[k][kk] ||= {}); for (const [a, b] of Object.entries(vv)) if (typeof b === 'number') t[a] = (t[a] || 0) + b; else t[a] = b; }
        else acc[k][kk] = vv;
      }
    }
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

// ---------- модели и цены ----------
// Prices live in data/prices.json (see lib/prices.mjs). opts.pricing may override for a single model.
import { modelInfo as priceInfo } from './prices.mjs';
export { prettyClaude, claudePrice } from './prices.mjs';
function modelInfo(id, pricing) { return (pricing && pricing(id)) || priceInfo(id); }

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

// Tokens of a model not covered by a cost the tool itself logged.
export function uncoveredTokens(m) {
  const d = (a, b) => Math.max(0, (a || 0) - (b || 0));
  return { input: d(m.input, m.costIn), output: d(m.output, m.costOut), cacheRead: d(m.cacheRead, m.costCR), cacheWrite: d(m.cacheWrite, m.costCW) };
}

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

// opts: { year, brand, product, name, pricing, benchmark (Claude Code only), coverage: {...}, notes: [],
//         private: true — drop the first prompt's text, project names and chat titles from the JSON }
// The result holds keys and numbers only (useCases[].key, clock.labelKey, personality.key…); slide text comes from locales.
export function buildData({ A: A0, minuteMap: wall, extra }, opts) {
  const YEAR = opts.year;
  const A = JSON.parse(JSON.stringify(A0));
  A.hours ||= new Array(24).fill(0); A.weekdays ||= new Array(7).fill(0);
  A.prompts ||= 0; A.sessions ||= []; A.days ||= {}; A.models ||= {};

  // модели и стоимость
  const modelRows = {};
  let usd = 0, tokIn = 0, tokOut = 0, tokCR = 0, tokCW = 0, unpriced = 0;
  for (const [id, m] of Object.entries(A.models)) {
    const info = modelInfo(id, opts.pricing);
    // Requests with a real logged cost keep it; every other token of the model is priced from the table
    // (a zero "cost" from subscriptions such as Z.AI Coding Plan is not a price, so it is priced too).
    const rest = uncoveredTokens(m);
    let cost = m.usd > 0 ? m.usd : 0;
    if (info.price) { const [pi, po, pr, pw] = info.price; cost += (rest.input * pi + rest.output * po + rest.cacheRead * pr + rest.cacheWrite * (pw ?? pi * 1.25)) / 1e6; }
    else unpriced += rest.input + rest.output + rest.cacheRead + rest.cacheWrite;
    usd += cost; tokIn += m.input; tokOut += m.output; tokCR += m.cacheRead; tokCW += m.cacheWrite;
    const r = (modelRows[info.name] ||= { name: info.name, family: info.family, msgs: 0, tokens: 0, output: 0, usd: 0, ids: [] });
    r.msgs += m.msgs; r.tokens += m.input + m.output + m.cacheRead + m.cacheWrite; r.output += m.output; r.usd += cost; r.ids.push(id);
  }
  const totalMsgs = Object.values(modelRows).reduce((a, r) => a + r.msgs, 0) || 1;
  const totalTok = Object.values(modelRows).reduce((a, r) => a + r.tokens, 0) || 1;
  const byMsgs = Object.values(modelRows).some(r => r.msgs > 0);
  const models = Object.values(modelRows).filter(r => r.msgs || r.tokens)
    .sort((a, b) => byMsgs ? b.msgs - a.msgs : b.tokens - a.tokens)
    .map(r => ({ ...r, share: byMsgs ? r.msgs / totalMsgs : r.tokens / totalTok, usd: Math.round(r.usd) }));

  // дни, серии, время
  const pad = n => (n < 10 ? '0' + n : '' + n);
  const activeDayKeys = Object.keys(A.days).filter(k => A.days[k].prompts || A.days[k].msgs).sort();
  let longest = 0, run = 0, prev = null, longestEnd = null;
  for (const k of activeDayKeys) {
    const d = new Date(k + 'T12:00:00');
    run = prev && Math.round((d - prev) / 864e5) === 1 ? run + 1 : 1;
    if (run > longest) { longest = run; longestEnd = k; }
    prev = d;
  }
  const activeMinutes = A.sessions.reduce((a, s) => a + s.activeMin, 0);
  let wallMinutes = 0; const wallByDay = {};
  const Y0 = new Date(YEAR, 0, 1).getTime();
  for (let i = 0; i < wall.length; i++) if (wall[i]) { wallMinutes++; const k = dayKey(new Date(Y0 + i * 60000)); wallByDay[k] = (wallByDay[k] || 0) + 1; }
  const tokenDays = activeDayKeys.filter(k => A.days[k].tokens > 0).length || 1;
  const biggest = activeDayKeys.reduce((b, k) => (!b || A.days[k].prompts > A.days[b].prompts ? k : b), null);
  const sessionsMain = A.sessions.filter(s => s.prompts > 0);
  const longestSession = sessionsMain.reduce((b, s) => (!b || s.activeMin > b.activeMin ? s : b), null);
  const sortedLens = sessionsMain.map(s => s.activeMin).sort((a, b) => a - b);
  const medianSession = sortedLens.length ? sortedLens[Math.floor(sortedLens.length / 2)] : 0;

  // проекты, жанры, тулы
  const projMap = {};
  for (const s of sessionsMain) {
    const name = s.project || '';
    const p = (projMap[name] ||= { name, minutes: 0, sessions: 0, prompts: 0 });
    p.minutes += s.activeMin; p.sessions++; p.prompts += s.prompts;
  }
  const projects = Object.values(projMap).sort((a, b) => b.minutes - a.minutes || b.prompts - a.prompts);
  const caseMap = {};
  for (const s of sessionsMain) { const k = LEGACY_CATEGORY_KEYS[s.cat] || s.cat || 'other'; const c = (caseMap[k] ||= { key: k, sessions: 0, prompts: 0 }); c.sessions++; c.prompts += s.prompts; }
  const caseTotal = sessionsMain.reduce((a, s) => a + s.prompts, 0) || 1;
  const useCases = Object.values(caseMap).sort((a, b) => b.prompts - a.prompts).map(c => ({ ...c, share: c.prompts / caseTotal }));
  const top = (o, n = 10) => Object.entries(o || {}).sort((a, b) => b[1] - a[1]).slice(0, n).map(([name, count]) => ({ name, count }));
  const toolTotal = Object.values(A.tools || {}).reduce((a, b) => a + b, 0);
  const langTotal = Object.values(A.langs || {}).reduce((a, b) => a + b, 0) || 1;
  const langs = top(A.langs, 8).map(l => ({ ...l, share: l.count / langTotal }));

  // перцентиль — только для Claude Code (см. topPercent)
  const perDay = usd / tokenDays;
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
  for (const k of activeDayKeys) heat[k] = A.days[k].prompts || Math.max(1, Math.round((A.days[k].msgs || 0) / 4));
  const peakHour = A.hours.indexOf(Math.max(...A.hours));
  const clockKey = peakHour >= 21 || peakHour < 4 ? 'owl' : peakHour < 10 ? 'lark' : peakHour < 13 ? 'morning' : peakHour < 18 ? 'afternoon' : 'evening';
  const priv = !!opts.private;
  const projRow = p => ({ name: priv ? null : p.name || null, hours: Math.round(p.minutes / 6) / 10, sessions: p.sessions, prompts: p.prompts });
  const firstDay = activeDayKeys[0] || null;
  const codeFirstDay = opts.coverage?.codeFirstDay ?? firstDay;
  const partial = opts.coverage?.partial ?? false;

  return {
    version: 2, year: YEAR, name: opts.name, generatedAt: new Date().toISOString(),
    brand: opts.brand, product: opts.product || opts.brand, sourceId: opts.sourceId, origin: opts.origin || null,
    notes: opts.notes || [],
    coverage: { firstDay, lastDay: activeDayKeys.at(-1) || null, codeFirstDay, partial, fromHistoryDays: opts.coverage?.fromHistoryDays || 0, files: A.files || 0, chat: false, note: opts.coverage?.note || null },
    totals: {
      sessions: A.sessions.length + (A.extraSessions || 0), prompts: A.prompts || 0, replies: A.assistantTurns || 0,
      activeHours: Math.round(wallMinutes / 60), minutes: Math.round(wallMinutes), claudeHours: Math.round(activeMinutes / 60),
      activeDays: activeDayKeys.length, longestStreak: longest, streakEnd: longestEnd,
      tokens: tokIn + tokOut + tokCR + tokCW, input: tokIn, output: tokOut, cacheRead: tokCR, cacheWrite: tokCW, unpricedTokens: unpriced,
      claudeWords: A.claudeWords || 0, promptWords: A.promptWords || 0, linesWritten: A.linesWritten || 0,
      filesTouched: A.filesTouched || 0, subagents: A.subagentsSpawned || 0, commits: A.gitCommits || 0, pushes: A.gitPushes || 0,
      webSearches: A.webSearches || 0, webFetches: A.webFetches || 0, toolCalls: toolTotal, projects: projects.length,
      versions: Object.keys(A.versions || {}).length, medianSessionMin: medianSession, chats: 0, codeSessions: sessionsMain.length,
    },
    chat: null,
    value: { usd: Math.round(usd), perActiveDay: Math.round(perDay * 100) / 100, topPct, benchmark: opts.benchmark ? 'anthropic-claude-code' : null },
    models: models.slice(0, 6), allModels: models, modelsBy: byMsgs ? 'replies' : 'tokens',
    projects: projects.slice(0, 5).map(projRow),
    allProjects: projects.slice(0, 30).map(projRow),
    skills: top(A.skills, 5), slash: top(A.slash, 5), tools: top(A.tools, 8),
    mcp: top(Object.fromEntries(Object.entries(A.mcp || {}).filter(([k]) => !/^[0-9a-f]{8}-[0-9a-f]{4}/i.test(k))), 5), agentTypes: top(A.agentTypes, 5),
    langs, useCases: useCases.slice(0, 8),
    clock: { hours: A.hours, peakHour, labelKey: clockKey }, weekdays: A.weekdays,
    heat,
    monthly: (() => { const m = {}, month = k => (m[k.slice(0, 7)] ||= { days: 0, prompts: 0, tokens: 0, hours: 0 }); for (const k of activeDayKeys) { const r = month(k); r.days++; r.prompts += A.days[k].prompts || 0; r.tokens += A.days[k].tokens || 0; }
      // hours of every day with activity, also of days with tool calls only: the months add up to activeHours
      for (const [k, minutes] of Object.entries(wallByDay)) month(k).hours += minutes / 60;
      for (const r of Object.values(m)) r.hours = Math.round(r.hours * 10) / 10; return m; })(),
    biggestDay: biggest ? { date: biggest, prompts: A.days[biggest].prompts, hours: Math.round((wallByDay[biggest] || 0) / 6) / 10, claudeHours: Math.round(A.days[biggest].minutes / 6) / 10, sessions: A.days[biggest].sessions } : null,
    longestSession: longestSession ? { project: priv ? null : longestSession.project || null, minutes: longestSession.activeMin, date: dayKey(new Date(longestSession.start)), prompts: longestSession.prompts } : null,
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
