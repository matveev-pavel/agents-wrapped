// Gemini CLI collector: chats in <GEMINI_CLI_HOME or ~>/.gemini/tmp/<project>/chats/session-*.json(l)
// (subagent chats in chats/<parentSessionId>/), project folders from projects.json and .project_root files.
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { dataDays } from '../lib/agg.mjs';
import { Split } from '../lib/via.mjs';
import { readLines, readJson } from '../lib/io.mjs';

export const id = 'gemini';
export const label = 'Gemini CLI';
export const brand = 'Gemini';

const tools = new Map(Object.entries({
  run_shell_command: 'Bash', read_file: 'Read', read_many_files: 'Read',
  replace: 'Edit', apply_patch: 'Edit', write_file: 'Write', grep_search: 'Grep',
  glob: 'Glob', list_directory: 'LS', google_web_search: 'WebSearch',
  web_fetch: 'WebFetch', activate_skill: 'Skill', write_todos: 'TodoWrite',
  delegate_to_agent: 'Agent', ask_agent: 'Agent',
}));

function visibleText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.flatMap(p => typeof p === 'string' ? [p] : !p?.thought && typeof p?.text === 'string' ? [p.text] : []).join('\n');
}

async function dirs(root) {
  return (await readdir(root, { withFileTypes: true }).catch(e => {
    if (e.code !== 'ENOENT') throw e;
    return [];
  })).filter(d => d.isDirectory()).map(d => d.name);
}

async function readSession(file, issues) {
  if (file.endsWith('.json')) return JSON.parse(await readFile(file, 'utf8'));
  const session = {};
  const byId = new Map();
  function readSnapshot({ messages, ...meta }) {
    Object.assign(session, meta);
    if (Array.isArray(messages)) {
      for (const msg of messages) if (msg?.id) byId.set(msg.id, msg);
    }
  }
  for await (const line of readLines(file)) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { issues.lines++; continue; }
    if (!row || typeof row !== 'object') continue;
    if (row.sessionId) readSnapshot(row);
    else if (row.$set) readSnapshot(row.$set);
    else if (row.$patch) {
      const patch = row.$patch;
      for (const update of patch.updates || [patch]) {
        const existing = byId.get(update.id);
        if (existing && update.content !== undefined) existing.content = update.content;
      }
    } else if (row.id && row.type && row.timestamp) {
      // The app rewrites message snapshots by id. Retain the activity already
      // recorded before a rewind or context compaction.
      byId.set(row.id, { ...byId.get(row.id), ...row });
    }
  }
  return { ...session, messages: [...byId.values()] };
}

function recordTool(session, ts, call) {
  const name = call.name || call.function?.name;
  if (!name) return;
  const args = call.args ?? call.function?.args ?? {};
  session.tool(ts, tools.get(name) || name, {
    command: args.command,
    file_path: args.file_path ?? args.path,
    file_paths: args.paths,
    content: args.content,
    new_string: args.new_string,
    skill: args.name ?? args.skill,
    subagent_type: args.agent_name,
  });
}

async function chatFiles(root) {
  const entries = await readdir(root, { withFileTypes: true }).catch(e => {
    if (e.code !== 'ENOENT') throw e;
    return [];
  });
  return entries.filter(f => f.isFile() && /\.jsonl?$/.test(f.name))
    .map(f => f.name).sort((a, b) => Number(b.endsWith('.jsonl')) - Number(a.endsWith('.jsonl')));
}

// Gemini CLI keeps its data in <home>/.gemini, where <home> is GEMINI_CLI_HOME if set.
export function geminiRoots(ctx, agentId = 'gemini') {
  const P = ctx.paths;
  const home = P.env.GEMINI_CLI_HOME ? path.resolve(P.env.GEMINI_CLI_HOME) : P.home;
  return ctx.homes(agentId, [path.join(home, '.gemini')]);
}

export async function collect(ctx) {
  const { year } = ctx;
  const split = new Split(ctx);
  const issues = { files: 0, lines: 0 };
  const seen = new Set();
  let retention = null;
  for (const root of geminiRoots(ctx)) {
    const sr = readJson(path.join(root, 'settings.json'))?.general?.sessionRetention;
    if (sr?.enabled) retention = sr.maxAge || sr.maxCount || 'on';
    // a missing or corrupt projects.json only loses the name → folder fallback, not the whole collector
    const pj = readJson(path.join(root, 'projects.json'), {});
    const projects = pj?.projects && typeof pj.projects === 'object' ? pj.projects : {};
    const historyDirs = new Set(await dirs(path.join(root, 'history')));
    const byProject = new Map(Object.entries(projects).map(([cwd, name]) => [name, cwd]));
    for (const project of await dirs(path.join(root, 'tmp'))) {
      const projectDir = path.join(root, 'tmp', project);
      const chats = path.join(projectDir, 'chats');
      const files = (await chatFiles(chats)).map(file => ({ file: path.join(chats, file) }));
      for (const parent of await dirs(chats)) {
        const childDir = path.join(chats, parent);
        for (const file of await chatFiles(childDir)) files.push({ file: path.join(childDir, file), parent });
      }
      const fallbackCwd = (await readFile(path.join(projectDir, '.project_root'), 'utf8').catch(() => '')).trim()
        || (historyDirs.has(project) && (await readFile(path.join(root, 'history', project, '.project_root'), 'utf8').catch(() => '')).trim())
        || byProject.get(project);
      for (const { file, parent: containerParent } of files) {
        let chat;
        try { chat = await readSession(file, issues); } catch { issues.files++; continue; }
        if (!chat?.sessionId || !Array.isArray(chat.messages) || seen.has(chat.sessionId)) continue;
        seen.add(chat.sessionId);
        const parent = chat.parentSessionId || containerParent;
        const cwd = chat.cwd || chat.directories?.[0] || fallbackCwd;
        const start = Date.parse(chat.startTime);
        const inYear = ts => ts && new Date(ts).getFullYear() === year;
        const events = chat.messages.map(m => ({ m, ts: Date.parse(m?.timestamp) || start }))
          .filter(({ m, ts }) => {
            if (!m || !inYear(ts)) return false;
            if (m.type !== 'user') return m.type === 'gemini' || m.type === 'assistant';
            const message = visibleText(m.displayContent ?? m.content);
            return !!message.trim() && !m.isSynthetic && !m.isMeta && !/^\s*<(?:session|hook)_context>/.test(message);
          }).sort((a, b) => a.ts - b.ts);
        if (!events.length) continue;
        const session = split.session({
          id: chat.sessionId, cwd, project: cwd ? null : project, entry: 'cli', parentId: parent || null,
          isSub: !!(parent || chat.kind === 'subagent'),
        });
        const seenMessages = new Set();
        const seenCalls = new Set();
        for (const { m, ts } of events) {
          if (!m || (m.id && seenMessages.has(m.id))) continue;
          if (m.id) seenMessages.add(m.id);
          const message = visibleText(m.displayContent ?? m.content);
          if (m.type === 'user') {
            session.prompt(ts, message);
          } else if (m.type === 'gemini' || m.type === 'assistant') {
            if (message.trim()) session.reply(ts, m.model, message);
            else session.event(ts);
            if (m.tokens) {
              // tokens.input is the whole prompt (cached part included); tool = toolUsePromptTokenCount, billed as input;
              // Gemini reports thoughts apart from the visible output
              const { input: totalInput = 0, cached = 0, output: visible = 0, thoughts = 0, tool = 0 } = m.tokens;
              session.usage(ts, m.model, { oneRequest: true,
                input: Math.max(0, totalInput - cached) + tool, cacheRead: cached, output: visible + thoughts, reasoning: thoughts,
              });
            }
            for (const call of m.toolCalls || []) {
              if (call.id && seenCalls.has(call.id)) continue;
              if (call.id) seenCalls.add(call.id);
              recordTool(session, ts, call);
            }
          }
        }
        session.end();
      }
    }
  }
  const notes = ['Gemini CLI chats from ~/.gemini/tmp/*/chats; working folders from projects.json and .project_root. Input tokens exclude the cached part.'];
  if (retention) notes.push(`Session retention is on (${retention}): older chats were deleted by Gemini CLI.`);
  if (issues.files || issues.lines) notes.push(`Skipped unreadable files: ${issues.files}, JSONL lines: ${issues.lines}.`);
  const parts = split.result();
  const firstDay = dataDays(parts)[0] || null;
  return {
    parts,
    coverage: {
      firstDay, logsFrom: retention ? firstDay : null,
      retention: { setting: 'general.sessionRetention in ~/.gemini/settings.json', howTo: 'If general.sessionRetention.enabled is true, set maxAge to "400d" (or disable it) to keep a full year of chats.' },
    },
    notes,
  };
}
