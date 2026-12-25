// Общий построитель агрегата для всех сборщиков (collectors/*.mjs).
// Повторяет логику upstream/scripts/scan-worker.mjs (claude-wrapped), но не привязан к формату Claude Code.
// Сборщик читает логи своего провайдера и вызывает методы сессии; на выходе { A, minuteMap } той же формы,
// что у claude-wrapped, поэтому lib/build.mjs и шаблон работают одинаково для всех источников.
import path from 'node:path';
import { GAP_CAP_MS, PLACEHOLDER, categorize, commandName, dayKey, inc, isBuiltin, isControl, newAgg, own, scorePrompt, scoreReply } from './common.mjs';
import { requestCost } from './prices.mjs';

export const LANGS = {
  ts: 'TypeScript', tsx: 'TypeScript', js: 'JavaScript', jsx: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript',
  py: 'Python', ipynb: 'Python', rb: 'Ruby', go: 'Go', rs: 'Rust', java: 'Java', kt: 'Kotlin', swift: 'Swift',
  c: 'C', h: 'C', cpp: 'C++', cc: 'C++', hpp: 'C++', cs: 'C#', php: 'PHP', scala: 'Scala', dart: 'Dart',
  lua: 'Lua', r: 'R', jl: 'Julia', ex: 'Elixir', exs: 'Elixir', sol: 'Solidity', zig: 'Zig', vue: 'Vue', svelte: 'Svelte',
  html: 'HTML', htm: 'HTML', css: 'CSS', scss: 'CSS', sass: 'CSS', less: 'CSS',
  md: 'Markdown', mdx: 'Markdown', txt: 'Plain text', rst: 'Plain text',
  json: 'JSON', jsonl: 'JSON', yaml: 'YAML', yml: 'YAML', toml: 'TOML', xml: 'XML', csv: 'CSV', tsv: 'CSV',
  sql: 'SQL', sh: 'Shell', bash: 'Shell', zsh: 'Shell', ps1: 'PowerShell', bat: 'Shell', dockerfile: 'Docker',
  svg: 'SVG', tf: 'Terraform', prisma: 'Prisma', graphql: 'GraphQL', gql: 'GraphQL',
};

// Канонические имена тулов (как у Claude Code). Сборщик приводит имена своего провайдера к ним,
// чтобы «личность» и слайд с тулами считались одинаково:
//   Bash (любой запуск команды в шелле), Read, Edit (правка/патч файла), Write (создание файла),
//   Grep, Glob (поиск файлов), LS, WebSearch, WebFetch, Agent (запуск сабагента), Skill, TodoWrite.
//   MCP-тулы: имя 'mcp__<server>__<tool>' (сервер попадёт в A.mcp, а в A.tools — как 'MCP').
//   Остальные тулы — как есть.
export const CANONICAL_TOOLS = ['Bash', 'Read', 'Edit', 'Write', 'Grep', 'Glob', 'LS', 'WebSearch', 'WebFetch', 'Agent', 'Skill', 'TodoWrite'];

// `git commit`, `git -C dir -c a=b --no-pager commit`: the subcommand itself, not any later word of the line.
const WORD = `(?:"[^"]*"|'[^']*'|[^\\s"';|&])+`;
const git = sub => new RegExp(`\\bgit(?:[ \\t]+(?:(?:-[Cc]|--git-dir|--work-tree)[ \\t]+${WORD}|-{1,2}\\w[\\w-]*(?:=${WORD})?))*[ \\t]+${sub}(?![\\w-])`);
const GIT_COMMIT = git('commit'), GIT_PUSH = git('push');

// Names that end up on slides and the share card (skills, subagent types) must never be file paths:
// a recipe given as /Users/me/secret-client/recipe.yaml becomes "recipe".
export function safeName(v) {
  let x = String(v ?? '').trim().replace(/^\/(?=[^/\\]*$)/, '');
  if (/[\\/]/.test(x) || x.startsWith('~')) x = (x.split(/[\\/]+/).filter(Boolean).pop() || '').replace(/\.(ya?ml|json|md|toml|txt)$/i, '');
  return x.slice(0, 80) || 'unknown';
}

export function projectName(cwd) {
  if (!cwd) return null;
  const root = String(cwd).split(/[\\/]\.claude[\\/]worktrees[\\/]/)[0];
  return path.basename(root).replace(/[-_][0-9a-f]{6,}$/i, '') || null;
}

// Days of the year with anything in a part ({ A }): prompts, sessions or tokens.
export const dataDays = parts => [...new Set(Object.values(parts).flatMap(p => [...Object.keys(p.A.days || {}), ...Object.keys(p.A.usage || {}), ...Object.keys(p.A.recorded || {})]))].sort();

// A part ({ A }) is worth keeping: it has requests, replies, sessions, tokens or tool calls.
export const hasData = A => !!(A.prompts || A.assistantTurns || A.sessions?.length || ['usage', 'recorded', 'tools'].some(k => Object.keys(A[k] || {}).length));

export class Builder {
  constructor(year) {
    this.year = year;
    this.A = newAgg();
    this.YEAR_START = new Date(year, 0, 1).getTime();
    this.minuteMap = new Uint8Array(367 * 1440); // минуты по настенным часам, когда шла хоть одна сессия
    this.seenPrompts = new Set();
    this.extra = {}; // произвольные данные источника для сводки (не для шаблона)
    this.ids = new Set(); // agent session ids seen (launchers use them to fill in only what no collector found)
  }

  inYear(ts) { return ts && new Date(ts).getFullYear() === this.year; }
  day(k) { return (this.A.days[k] ||= { prompts: 0, sessions: 0 }); }
  minute(ts) { return Math.max(0, Math.min(this.minuteMap.length - 1, Math.floor((ts - this.YEAR_START) / 60000))); }
  // Строка журнала токенов: день и модель.
  entry(ts, model) {
    const day = (this.A.usage[dayKey(new Date(ts))] ||= {});
    return own(day, model || 'unknown', { msgs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, usd: 0, unpriced: 0 });
  }

  // meta: { id, project?, cwd?, entry?, isSub? }
  //   isSub=true — сабагент/дочерняя сессия: токены и тулы считаются, а промпты, время и сессии — нет
  //   (как в claude-wrapped, чтобы параллельные сабагенты не раздували часы).
  session(meta) { if (meta?.id != null) this.ids.add(String(meta.id)); return new Session(this, meta); }

  result() { return { A: this.A, minuteMap: this.minuteMap, extra: this.extra, ids: [...this.ids] }; }
}

class Session {
  constructor(b, meta) {
    this.b = b; this.A = b.A;
    this.id = meta.id; this.cwd = meta.cwd || null; this.project = meta.project || null;
    this.entry = meta.entry || null; this.isSub = !!meta.isSub;
    this.start = 0; this.endTs = 0; this.last = 0;
    this.spans = []; this.runFrom = 0; this.run = { ms: 0, ts: 0 }; // active stretches; the longest one without a pause
    this.prompts = 0; this.msgs = 0; this.tokens = 0;
    this.text = ''; this.textPrompts = 0; this.days = new Set();
    this.A.files++;
    if (this.isSub) this.A.subagentFiles++;
  }

  // Любая активность с меткой времени (ответ, вызов тула, результат тула). Возвращает false вне года.
  event(ts, kind = null) {
    if (!ts || !this.b.inYear(ts)) return false;
    if (!this.start || ts < this.start) this.start = ts;
    if (ts > this.endTs) this.endTs = ts;
    if (ts > this.last) {
      if (!this.last || ts - this.last > GAP_CAP_MS) this.runFrom = ts;
      if (this.last && !this.isSub) this.stretch(ts - Math.min(ts - this.last, GAP_CAP_MS), ts);
      if (ts - this.runFrom > this.run.ms) this.run = { ms: ts - this.runFrom, ts: this.runFrom };
      this.last = ts;
    }
    if (!this.isSub && kind) this.days.add(dayKey(new Date(ts)));
    return true;
  }

  stretch(from, to) {
    const a = this.b.minute(from), z = this.b.minute(to), prev = this.spans.at(-1);
    if (prev && a <= prev[1] + 1) prev[1] = Math.max(prev[1], z); else this.spans.push([a, z]);
    this.b.minuteMap.fill(1, a, z + 1);
  }

  // Промпт, набранный человеком (не системные обёртки и не результаты тулов). dedupeKey — чтобы не считать
  // повтор одного промпта дважды (например, если он записан и в истории, и в транскрипте).
  prompt(ts, text, { dedupeKey = null } = {}) {
    if (this.isSub) return;
    const t = String(text || '').trim();
    if (!t) return;
    // служебные сообщения bb (от других тредов, системы, воркфлоу) — не промпты человека
    if (/^\[(bb|BB)[ \]]/.test(t) || t.startsWith('[SYSTEM NOTIFICATION')) { this.A.agentMessages = (this.A.agentMessages || 0) + 1; this.event(ts); return; }
    if (isControl(t)) { this.event(ts); return; }
    if (!this.event(ts, 'prompt')) return;
    if (dedupeKey) { if (this.b.seenPrompts.has(dedupeKey)) return; this.b.seenPrompts.add(dedupeKey); }
    const A = this.A, d = new Date(ts);
    const typed = t.replace(PLACEHOLDER, ' ').trim();
    const slash = commandName(t);
    if (slash && !isBuiltin(slash)) { A.slashPrompts++; inc(A.slash, slash); }
    const dollar = t.match(/^\$([a-z][\w:-]*)(?=\s|$)/i); // вызов скилла в Codex: $skill-name
    if (dollar) { A.slashPrompts++; inc(A.skills, dollar[1]); }
    A.prompts++; this.prompts++;
    this.b.day(dayKey(d)).prompts++;
    A.hours[d.getHours()]++;
    A.weekdays[d.getDay()]++;
    if (this.entry) inc(A.entrypoints, this.entry);
    const words = scorePrompt(A, typed);
    if (this.textPrompts < 3) { this.text += ' ' + typed.slice(0, 1500); this.textPrompts++; }
    // the first prompt of the year is shown on a slide: one that has words in it
    if (/\p{L}/u.test(typed) && (!A.firstPrompt || ts < A.firstPrompt.ts)) A.firstPrompt = { ts, text: typed.replace(/\s+/g, ' ').slice(0, 160), project: this.projectName() };
    if (!A.longestPrompt || words > A.longestPrompt.words) A.longestPrompt = { ts, words };
  }

  interrupt(ts = null) { if (ts && !this.b.inYear(ts)) return; this.A.interrupts++; }

  // Одно сообщение ассистента (один ответ модели). text — видимый текст ответа (может быть пустым).
  // model === false — ответ есть, но приписывать его модели нечему.
  reply(ts, model, text = '') {
    if (!this.event(ts, 'msg')) return;
    if (model !== false) this.b.entry(ts, model).msgs++;
    if (!this.isSub) { this.A.assistantTurns++; this.msgs++; }
    if (text) scoreReply(this.A, text);
  }

  // Токены и их цена. input — только НЕкэшированный вход (у OpenAI вычти cached из input_tokens), cacheRead —
  // чтение кэша, cacheWrite — запись кэша (у Anthropic cache_creation), cacheWrite1h — её часть на час.
  // usd — фактическая стоимость, если источник её записывает; иначе по таблице цен. oneRequest: true — числа
  // относятся к одному запросу к модели, тогда тариф зависит от длины его промпта.
  usage(ts, model, u = {}) {
    if (ts && !this.b.inYear(ts)) return;
    const n = { input: u.input || 0, output: u.output || 0, cacheRead: u.cacheRead || 0, cacheWrite: u.cacheWrite || 0, cacheWrite1h: u.cacheWrite1h || 0 };
    const tokens = n.input + n.output + n.cacheRead + n.cacheWrite;
    const m = this.b.entry(ts || this.last || this.b.YEAR_START, model);
    m.input += n.input; m.output += n.output; m.cacheRead += n.cacheRead; m.cacheWrite += n.cacheWrite;
    const usd = u.usd > 0 ? u.usd : requestCost(model, { ...n, context: u.oneRequest ? n.input + n.cacheRead + n.cacheWrite : undefined });
    if (usd == null) m.unpriced += tokens; else m.usd += usd;
    this.tokens += tokens;
    if (u.webSearches) this.A.webSearches += u.webSearches;
  }

  // Вызов тула. name — каноническое имя (см. CANONICAL_TOOLS) или 'mcp__server__tool'.
  // input: { command?, file_path?, content?, new_string?, skill?, subagent_type? } — что известно.
  tool(ts, name, input = {}) {
    // a dated call from another year is not part of this year's story (tools, commits, languages, files)
    if (ts && !this.event(ts, null)) return;
    const A = this.A;
    name = name || 'unknown';
    if (name.startsWith('mcp__')) { inc(A.mcp, name.split('__')[1] || 'mcp'); inc(A.tools, 'MCP'); }
    else inc(A.tools, name);
    if (name === 'Skill' && input.skill) inc(A.skills, safeName(input.skill));
    if (name === 'Agent' || name === 'Task') { A.subagentsSpawned++; inc(A.agentTypes, safeName(input.subagent_type || 'general-purpose')); }
    if (name === 'WebFetch') A.webFetches++;
    if (name === 'WebSearch') A.webSearches++;
    if (name === 'TodoWrite') A.todoUpdates++;
    if (name === 'Bash' && typeof input.command === 'string') {
      if (GIT_COMMIT.test(input.command)) A.gitCommits++;
      if (GIT_PUSH.test(input.command)) A.gitPushes++;
    }
    const fps = Array.isArray(input.file_paths) ? input.file_paths : [input.file_path || input.notebook_path || input.path].filter(Boolean);
    if (/^(Edit|Write|MultiEdit|NotebookEdit|Read)$/.test(name)) {
      for (const fp of fps) {
        if (typeof fp !== 'string') continue;
        const base = path.basename(fp).toLowerCase();
        const ext = base === 'dockerfile' ? 'dockerfile' : base.includes('.') ? base.split('.').pop() : '';
        const lang = Object.hasOwn(LANGS, ext) && LANGS[ext];
        if (lang) inc(A.langs, lang, name === 'Read' ? 1 : 3);
      }
    }
    if (name === 'Write' && typeof input.content === 'string') A.linesWritten += input.content.split('\n').length;
    if (name === 'Edit' && typeof input.new_string === 'string') A.linesWritten += input.new_string.split('\n').length;
    if (name === 'Edit' && typeof input.lines === 'number') A.linesWritten += input.lines;
  }

  projectName() { return this.project || projectName(this.cwd); }

  // Закрыть сессию: попадает в A.sessions (только основные, не сабагенты).
  end() {
    if (this.isSub || !this.start) return;
    for (const k of this.days) this.b.day(k).sessions++;
    this.A.sessions.push({
      project: this.projectName() || 'unknown', cwd: this.cwd, start: this.start, end: this.endTs,
      spans: this.spans, run: this.run, prompts: this.prompts, msgs: this.msgs, tokens: this.tokens,
      entry: this.entry, cat: categorize(this.text), weekday: new Date(this.start).getDay(),
    });
  }
}
