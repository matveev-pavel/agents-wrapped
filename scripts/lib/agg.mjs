// Общий построитель агрегата для всех сборщиков (collectors/*.mjs).
// Повторяет логику upstream/scripts/scan-worker.mjs (claude-wrapped), но не привязан к формату Claude Code.
// Сборщик читает логи своего провайдера и вызывает методы сессии; на выходе { A, minuteMap } той же формы,
// что у claude-wrapped, поэтому lib/build.mjs и шаблон работают одинаково для всех источников.
import path from 'node:path';
import { GAP_CAP_MS, categorize, dayKey, inc, newAgg, scorePrompt, scoreReply } from './common.mjs';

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

// usd + costIn/costOut/costCR/costCW: real cost the tool logged and the tokens it covers; the rest is priced from the table.
const emptyModel = () => ({ msgs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, usd: 0, hasUsd: 0, costIn: 0, costOut: 0, costCR: 0, costCW: 0 });

export class Builder {
  constructor(year) {
    this.year = year;
    this.A = newAgg();
    this.A.models = {};
    this.YEAR_START = new Date(year, 0, 1).getTime();
    this.minuteMap = new Uint8Array(367 * 1440); // минуты по настенным часам, когда шла хоть одна сессия
    this.fileSet = new Set();
    this.seenPrompts = new Set();
    this.extra = {}; // произвольные данные источника для сводки (не для шаблона)
    this.ids = new Set(); // agent session ids seen (launchers use them to fill in only what no collector found)
  }

  inYear(ts) { return ts && new Date(ts).getFullYear() === this.year; }
  day(k) { return (this.A.days[k] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0 }); }
  markMinutes(from, to) {
    const a = Math.max(0, Math.floor((from - this.YEAR_START) / 60000));
    const b = Math.min(this.minuteMap.length - 1, Math.floor((to - this.YEAR_START) / 60000));
    for (let i = a; i <= b; i++) this.minuteMap[i] = 1;
  }

  // meta: { id, project?, cwd?, entry?, isSub? }
  //   isSub=true — сабагент/дочерняя сессия: токены и тулы считаются, а промпты, время и сессии — нет
  //   (как в claude-wrapped, чтобы параллельные сабагенты не раздували часы).
  session(meta) { if (meta?.id != null) this.ids.add(String(meta.id)); return new Session(this, meta); }

  model(id) { return (this.A.models[id || 'unknown'] ||= emptyModel()); }

  result() {
    this.A.filesTouched = this.fileSet.size;
    return { A: this.A, minuteMap: this.minuteMap, extra: this.extra, ids: [...this.ids] };
  }
}

class Session {
  constructor(b, meta) {
    this.b = b; this.A = b.A;
    this.id = meta.id; this.cwd = meta.cwd || null; this.project = meta.project || null;
    this.entry = meta.entry || null; this.isSub = !!meta.isSub;
    this.start = 0; this.endTs = 0; this.last = 0; this.activeMs = 0;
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
    if (this.last && ts > this.last) {
      const add = Math.min(ts - this.last, GAP_CAP_MS);
      this.activeMs += add;
      if (!this.isSub) { this.b.day(dayKey(new Date(ts))).minutes += add / 60000; this.b.markMinutes(ts - add, ts); }
    }
    if (ts > this.last) this.last = ts;
    if (!this.isSub && kind) this.days.add(dayKey(new Date(ts)));
    return true;
  }

  // Промпт, набранный человеком (не системные обёртки и не результаты тулов). dedupeKey — чтобы не считать
  // повтор одного промпта дважды (например, если он записан и в истории, и в транскрипте).
  prompt(ts, text, { dedupeKey = null } = {}) {
    if (this.isSub) return;
    const t = String(text || '').trim();
    if (!t) return;
    // служебные сообщения bb (от других тредов, системы, воркфлоу) — не промпты человека
    if (/^\[(bb|BB)[ \]]/.test(t) || t.startsWith('[SYSTEM NOTIFICATION')) { this.A.agentMessages = (this.A.agentMessages || 0) + 1; this.event(ts, null); return; }
    if (!this.event(ts, 'prompt')) return;
    if (dedupeKey) { if (this.b.seenPrompts.has(dedupeKey)) return; this.b.seenPrompts.add(dedupeKey); }
    const A = this.A, d = new Date(ts);
    let prompt = t;
    const slash = t.match(/^\/([A-Za-z][\w:.-]*)(?=\s|$)/); // «/Users/...» — путь, а не команда
    if (slash) { A.slashPrompts++; inc(A.slash, slash[1]); }
    const dollar = t.match(/^\$([a-z][\w:-]*)(?=\s|$)/i); // вызов скилла в Codex: $skill-name
    if (dollar) { A.slashPrompts++; inc(A.skills, dollar[1]); }
    A.prompts++; this.prompts++;
    this.b.day(dayKey(d)).prompts++;
    A.hours[d.getHours()]++;
    A.weekdays[d.getDay()]++;
    if (this.entry) inc(A.entrypoints, this.entry);
    const words = scorePrompt(A, prompt);
    if (this.textPrompts < 3) { this.text += ' ' + prompt.slice(0, 1500); this.textPrompts++; }
    const snippet = prompt.replace(/\s+/g, ' ').slice(0, 160);
    if (!A.firstPrompt || ts < A.firstPrompt.ts) A.firstPrompt = { ts, text: snippet, project: this.projectName() };
    if (!A.longestPrompt || words > A.longestPrompt.words) A.longestPrompt = { ts, words };
  }

  interrupt(ts = null) { if (ts && !this.b.inYear(ts)) return; this.A.interrupts++; }

  // Одно сообщение ассистента (один ответ модели). text — видимый текст ответа (может быть пустым).
  reply(ts, model, text = '') {
    if (!this.event(ts, 'msg')) return;
    const m = this.b.model(model);
    m.msgs++;
    if (!this.isSub) { this.A.assistantTurns++; this.msgs++; this.b.day(dayKey(new Date(ts))).msgs++; }
    if (text) scoreReply(this.A, text);
  }

  // Токены. input — только НЕкэшированный вход (у OpenAI вычти cached из input_tokens), cacheRead — чтение
  // кэша, cacheWrite — запись кэша (у Anthropic cache_creation), reasoning — справочно (уже входит в output у
  // OpenAI; не добавляй его к output второй раз). usd — фактическая стоимость, если источник её записывает.
  usage(ts, model, u = {}) {
    if (ts && !this.b.inYear(ts)) return;
    const m = this.b.model(model);
    const input = u.input || 0, output = u.output || 0, cr = u.cacheRead || 0, cw = u.cacheWrite || 0;
    m.input += input; m.output += output; m.cacheRead += cr; m.cacheWrite += cw; m.reasoning += u.reasoning || 0;
    if (u.usd != null && u.usd > 0) { m.usd += u.usd; m.hasUsd = 1; m.costIn = (m.costIn || 0) + input; m.costOut = (m.costOut || 0) + output; m.costCR = (m.costCR || 0) + cr; m.costCW = (m.costCW || 0) + cw; }
    const tok = input + output + cr + cw;
    this.tokens += tok;
    if (ts) this.b.day(dayKey(new Date(ts))).tokens += tok;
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
      if (/\bgit\b[^\n]*\bcommit\b/.test(input.command)) A.gitCommits++;
      if (/\bgit\b[^\n]*\bpush\b/.test(input.command)) A.gitPushes++;
    }
    const fps = Array.isArray(input.file_paths) ? input.file_paths : [input.file_path || input.notebook_path || input.path].filter(Boolean);
    if (/^(Edit|Write|MultiEdit|NotebookEdit|Read)$/.test(name)) {
      for (const fp of fps) {
        if (typeof fp !== 'string') continue;
        const base = path.basename(fp).toLowerCase();
        const ext = base === 'dockerfile' ? 'dockerfile' : base.includes('.') ? base.split('.').pop() : '';
        const lang = LANGS[ext];
        if (lang) inc(A.langs, lang, name === 'Read' ? 1 : 3);
        if (name !== 'Read' && this.b.fileSet.size < 200000) this.b.fileSet.add(fp);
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
      activeMin: Math.round(this.activeMs / 60000), prompts: this.prompts, msgs: this.msgs, tokens: this.tokens,
      entry: this.entry, cat: categorize(this.text), weekday: new Date(this.start).getDay(),
    });
  }
}
