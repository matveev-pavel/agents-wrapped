// Factory Droid (`droid`): `~/.factory/sessions/<cwd with non-alphanumerics as '-'>/<sessionId>.jsonl` (transcript) and
// `<sessionId>.settings.json` (model and running token totals of that session only). FACTORY_HOME_OVERRIDE replaces the
// home dir; on Windows it is %USERPROFILE%\.factory. Some docs mention `~/.factory/projects/`: read as a fallback.
// Workers (subagents) are separate sessions with session_start.callingSessionId.
import path from 'node:path';
import { Split } from '../lib/via.mjs';
import { mtime, readJson, readJsonl, walk } from '../lib/io.mjs';
import { scaleUsage, yearShare } from './_yearshare.mjs';

export const id = 'droid';
export const label = 'Factory Droid';
export const brand = 'Droid';

const TOOLS = {
  Execute: 'Bash', Bash: 'Bash', Read: 'Read', View: 'Read', Edit: 'Edit', MultiEdit: 'Edit', ApplyPatch: 'Edit',
  Create: 'Write', Write: 'Write', LS: 'LS', Glob: 'Glob', Grep: 'Grep', Task: 'Agent', FetchUrl: 'WebFetch',
  WebFetch: 'WebFetch', WebSearch: 'WebSearch', TodoWrite: 'TodoWrite', Skill: 'Skill',
};
const iso = s => { const t = Date.parse(s || ''); return Number.isFinite(t) ? t : 0; };

// custom:Claude-Opus-4.5-[Anthropic]-0 → claude-opus-4-5
export function normDroidModel(m) {
  if (!m || m === 'auto') return null;
  return String(m).replace(/^custom:/i, '').replace(/-?\[[^\]]*\]/g, '').replace(/-\d+$/, '').toLowerCase().replace(/\./g, '-').replace(/-+/g, '-').replace(/-$/, '');
}

function promptText(content) {
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
  if (blocks.some(b => b?.type === 'tool_result')) return null;
  const t = blocks.filter(b => b?.type === 'text' && typeof b.text === 'string')
    .map(b => b.text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim()).filter(Boolean).join('\n');
  return t || (blocks.some(b => b?.type === 'image') ? '[image]' : null);
}

export async function collect(ctx) {
  const { year, paths: P } = ctx;
  const split = new Split(ctx);
  const notes = [];
  const st = { sessions: 0, bad: 0, noSettings: 0, noModel: 0, crossYear: 0 };
  const base = P.env.FACTORY_HOME_OVERRIDE ? path.join(path.resolve(P.env.FACTORY_HOME_OVERRIDE), '.factory') : P.join('.factory');
  const roots = ctx.homes('droid', [path.join(base, 'sessions'), path.join(base, 'projects')]);

  // One file per session id (the newest copy wins: archive/ and the project folder may hold the same session).
  const files = new Map();
  for (const r of roots) for (const f of walk(r, n => n.endsWith('.jsonl'), { maxDepth: 4 })) {
    const sid = path.basename(f, '.jsonl');
    const prev = files.get(sid);
    if (!prev || mtime(f) > mtime(prev)) files.set(sid, f);
  }

  const sessions = [];
  for (const [sid, file] of files) {
    const lines = [];
    let start = null;
    for await (const e of readJsonl(file, st)) { if (e.type === 'session_start') start ||= e; else if (e.type === 'message') lines.push(e); }
    const settings = readJson(file.replace(/\.jsonl$/, '.settings.json'));
    sessions.push({ sid: start?.id || sid, file, start, lines, settings });
  }
  // Parents before workers, so a worker inherits its parent's via label.
  sessions.sort((a, b) => (a.start?.callingSessionId ? 1 : 0) - (b.start?.callingSessionId ? 1 : 0));

  for (const { sid, file, start, lines, settings } of sessions) {
    const parentId = start?.callingSessionId && start?.callingToolUseId ? start.callingSessionId : null;
    const fallbackModel = normDroidModel(settings?.effectiveFactoryRouterModel?.modelId) || normDroidModel(settings?.model) || 'unknown';
    const named = lines.some(l => l.message?.role === 'assistant' && l.message.modelId);
    const s = split.session({ id: sid, cwd: start?.cwd || null, parentId, isSub: !!parentId, entry: 'cli' });
    let last = 0, lastModel = fallbackModel, firstUser = true;
    const replyTimes = [], allTimes = [];
    for (const l of lines) {
      const m = l.message || {};
      const ts = iso(l.timestamp) || last;
      if (!ts) continue;
      last = Math.max(last, ts);
      allTimes.push(ts);
      if (m.visibility === 'user_only') { s.event(ts); continue; }
      if (m.role === 'user') {
        const t = promptText(m.content);
        // A worker's first message is the task from its parent (isSub drops it anyway).
        if (t && !(parentId && firstUser)) s.prompt(ts, t); else s.event(ts);
        if (t) firstUser = false;
        continue;
      }
      if (m.role !== 'assistant') continue;
      // Modern transcripts mark real model calls with modelId; legacy ones have none at all.
      if (named && !m.modelId) { s.event(ts); continue; }
      const model = m.modelId || fallbackModel;
      lastModel = model;
      replyTimes.push(ts);
      const blocks = Array.isArray(m.content) ? m.content : [];
      s.reply(ts, model, typeof m.content === 'string' ? m.content : blocks.filter(b => b?.type === 'text').map(b => b.text).join('\n'));
      for (const b of blocks) {
        if (b?.type !== 'tool_use' || !b.name) continue;
        const a = b.input || {};
        s.tool(ts, TOOLS[b.name] || b.name, {
          command: a.command, file_path: a.file_path ?? a.notebook_path ?? a.path, content: a.content,
          new_string: a.new_str ?? a.new_string, subagent_type: a.subagent_type, skill: a.skill ?? a.name,
        });
      }
    }
    // Running totals of this session only (never inclusiveTokenUsage: workers have their own file).
    const u = settings?.tokenUsage;
    if (u) {
      // A session that crosses New Year: split its total by the share of its replies in each year.
      const ys = yearShare(replyTimes.length ? replyTimes : allTimes, year) || yearShare([mtime(file)], year);
      if (ys?.crosses) st.crossYear++;
      if (ys?.share) s.usage(ys.at, named ? lastModel : fallbackModel, scaleUsage({
        input: u.inputTokens || 0, output: u.outputTokens || 0, cacheRead: u.cacheReadTokens || 0, cacheWrite: u.cacheCreationTokens || 0, reasoning: u.thinkingTokens || 0,
      }, ys.share));
    } else st.noSettings++;
    if (lastModel === 'unknown') st.noModel++;
    s.end();
    st.sessions++;
  }

  const parts = split.result();
  const days = Object.values(parts).flatMap(r => Object.keys(r.A.days || {})).sort();
  if (!roots.length) notes.push('Factory Droid sessions not found (~/.factory/sessions).');
  else if (!days.length) notes.push(`No Factory Droid activity in ${year}.`);
  if (st.sessions) notes.push('Droid keeps only per-session token totals: each session\'s tokens are dated to its last message, under its last model.');
  if (st.crossYear) notes.push(`${st.crossYear} Droid sessions cross a year boundary: their token totals are split by the share of replies in ${year}.`);
  if (st.noSettings) notes.push(`${st.noSettings} Droid sessions have no .settings.json (no token data).`);
  if (st.bad) notes.push(`${st.bad} unreadable Droid transcript lines skipped.`);
  return { parts, coverage: { firstDay: days[0] || null, partial: false }, notes };
}
