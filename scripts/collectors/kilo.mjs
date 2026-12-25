// Kilo Code: the Kilo CLI, the VS Code extension `kilocode.kilo-code` 7+, JetBrains and Agent Manager all run the same
// `kilo serve` backend (an OpenCode fork) and share one SQLite database:
//   ${XDG_DATA_HOME:-~/.local/share}/kilo/kilo.db   (also on macOS and Windows: Kilo uses xdg-basedir)
// Dev channels write kilo-<channel>.db; KILO_DB points at a custom file. Tables session/message/part as in OpenCode v1;
// tokens are summed from `step-finish` parts (message.data.tokens holds only the last step). Newer builds also write the
// OpenCode 2 table session_message (type column, content inline or in session_part): a session's messages from both
// tables are merged by message id, the v1 row (with its step parts) winning.
// The classic extension (before 7, a Roo fork) kept tasks in `<User>/globalStorage/kilocode.kilo-code/tasks/<id>/`
// (Roo format, see _clinetasks.mjs) and the old CLI in `~/.kilocode/cli/global/tasks/<id>/`. Kilo 7 can import those
// (and Roo tasks) into kilo.db as `ses_migrated_*` sessions with model "legacy" and zero tokens: when the original task
// is still on disk, the imported copy is skipped.
import fs from 'node:fs';
import path from 'node:path';
import { dataDays } from '../lib/agg.mjs';
import { Split } from '../lib/via.mjs';
import { openDb } from '../lib/io.mjs';
import { extensionStorages } from './_vscode.mjs';
import { findTasks, readTask, replayTask, taskIndex } from './_clinetasks.mjs';
import { rooRoots } from './roo.mjs';

export const id = 'kilo';
export const label = 'Kilo Code';
export const brand = 'Kilo Code';

const TOOLS = {
  bash: 'Bash', shell: 'Bash', read: 'Read', edit: 'Edit', multiedit: 'Edit', patch: 'Edit', apply_patch: 'Edit',
  write: 'Write', grep: 'Grep', glob: 'Glob', ls: 'LS', list: 'LS', websearch: 'WebSearch', webfetch: 'WebFetch',
  codesearch: 'Grep', task: 'Agent', skill: 'Skill', todowrite: 'TodoWrite',
};
const toolInput = (a = {}) => ({
  command: a.command, file_path: a.filePath ?? a.file_path ?? a.path, content: a.content,
  new_string: a.newString ?? a.new_string, skill: a.skill ?? a.name, subagent_type: a.subagent_type ?? a.subagentType,
});
const parse = s => { try { return JSON.parse(s); } catch { return null; } };

// A session_message row (OpenCode 2 layout) in the shape of a v1 message + parts, or null for rows that are not a
// prompt or a reply (synthetic context, model switches, …). parts2(id) reads session_part when `content` is empty.
function fromV2(row, parts2) {
  const m = parse(row.data) || {};
  const role = row.type === 'user' ? 'user' : row.type === 'assistant' || row.type === 'compaction' ? 'assistant' : null;
  if (!role) return null;
  let content = Array.isArray(m.content) ? m.content : [];
  if (!content.length && parts2) content = parts2(row.id);
  const parts = content.filter(p => p && typeof p === 'object').map(p => (p.type !== 'tool' ? p : {
    type: 'tool', callID: p.callID ?? p.id, tool: p.tool ?? p.name,
    state: { input: p.state?.input || {}, time: { start: p.time?.created ?? p.state?.time?.start, end: p.time?.completed ?? p.state?.time?.end } },
  }));
  if (role === 'user' && typeof m.text === 'string' && !parts.some(p => p.type === 'text')) parts.unshift({ type: 'text', text: m.text });
  if (role === 'user' && m.files?.length) parts.push({ type: 'file' });
  const error = m.error?.type === 'aborted' ? { name: 'MessageAbortedError' } : m.error;
  const data = {
    role, time: m.time, modelID: m.model?.id ?? m.modelID, providerID: m.model?.providerID ?? m.providerID, model: m.model,
    tokens: m.tokens, cost: m.cost, error, summary: row.type === 'compaction' || m.summary, editorContext: m.editorContext,
  };
  return { id: row.id, data, created: row.time_created, parts };
}

// Text of a migrated (legacy) user message: the Roo/Cline wrappers around what the person typed.
function legacyText(t) {
  const m = t.match(/<(task|feedback|user_message|answer)>([\s\S]*?)<\/\1>/);
  if (m) return m[2].trim();
  const rest = t.replace(/<environment_details>[\s\S]*?<\/environment_details>/g, '').trim();
  return /^\[[^\]]+\] Result:/.test(rest) ? '' : rest;
}

export async function collect(ctx) {
  const { year, paths: P } = ctx;
  const split = new Split(ctx);
  const notes = [];
  const st = { sessions: 0, migratedSkipped: 0, migratedKept: 0, v2: 0, unreadable: 0, classic: 0, badV1: 0 };
  const first = new Date(year, 0, 1).getTime(), last = new Date(year + 1, 0, 1).getTime();

  // ---------- classic tasks (old extension, old CLI) ----------
  const classicRoots = [
    ...extensionStorages(P, ['kilocode.kilo-code']).map(x => ({ dir: x.dir, entry: 'vscode' })),
    ...ctx.homes('kilo', [P.join('.kilocode', 'cli', 'global')]).map(dir => ({ dir, entry: 'cli' })),
  ].filter(r => P.exists(path.join(r.dir, 'tasks')));
  const classic = findTasks(classicRoots);
  // Original tasks still on disk: their imported copies in kilo.db are skipped (Roo tasks are counted by `roo`).
  const originals = new Set([...classic.map(t => t.id), ...findTasks(rooRoots(P)).map(t => t.id)]);

  // ---------- kilo.db ----------
  const dbFiles = [];
  if (P.env.KILO_DB && path.isAbsolute(P.env.KILO_DB) && P.exists(P.env.KILO_DB)) dbFiles.push(P.env.KILO_DB);
  for (const r of ctx.homes('kilo', [path.join(P.xdgData, 'kilo')])) {
    let names = []; try { names = fs.readdirSync(r); } catch {}
    for (const n of names.sort()) if (/^kilo(-[\w.-]+)?\.db$/.test(n)) dbFiles.push(path.join(r, n));
  }
  const done = new Set();
  for (const file of dbFiles) {
    const db = await openDb(file);
    if (!db) { st.unreadable++; continue; }
    try {
      const tables = new Set(db.tables());
      const hasV1 = tables.has('message') && tables.has('part');
      const hasV2 = tables.has('session_message');
      const hasParts2 = tables.has('session_part');
      if (!(tables.has('session') || tables.has('session_v2')) || !(hasV1 || hasV2)) { notes.push(`${path.basename(file)} has no session/message tables (unknown Kilo schema).`); continue; }
      const sessions = [];
      for (const t of ['session', 'session_v2']) if (tables.has(t)) sessions.push(...db.all(`SELECT id, parent_id, slug, directory, time_created FROM ${t}`));
      sessions.sort((a, b) => Number(!!a.parent_id) - Number(!!b.parent_id) || a.time_created - b.time_created);
      const parts2 = hasParts2 ? mid => db.all('SELECT type, data FROM session_part WHERE message_id = ? ORDER BY ordinal', mid)
        .map(p => { const d = parse(p.data); return d && typeof d === 'object' ? { type: p.type, ...d } : null; }).filter(Boolean) : null;
      for (const meta of sessions) {
        if (done.has(meta.id)) continue;
        done.add(meta.id);
        const migrated = String(meta.id).startsWith('ses_migrated_');
        const covered = migrated && originals.has(String(meta.slug));
        const msgs = hasV1 ? db.all('SELECT id, data, time_created FROM message WHERE session_id = ? AND time_created >= ? AND time_created < ? ORDER BY time_created, id', meta.id, first, last) : [];
        const partsBy = new Map();
        if (msgs.length) for (const p of db.all('SELECT message_id, data FROM part WHERE session_id = ? ORDER BY id', meta.id)) {
          const d = parse(p.data); if (!d) continue;
          let arr = partsBy.get(p.message_id); if (!arr) partsBy.set(p.message_id, arr = []); arr.push(d);
        }
        // A v1 row whose data does not parse to a prompt or a reply (cut-off JSON) is dropped: a v2 copy of the same
        // message, if any, is used instead.
        const usable = d => d && typeof d === 'object' && (d.role === 'user' || d.role === 'assistant');
        const rows = [];
        for (const m of msgs) {
          const data = parse(m.data);
          if (usable(data)) rows.push({ id: m.id, data, created: m.time_created, parts: partsBy.get(m.id) || [] });
          else if (!data || typeof data !== 'object') st.badV1++;
        }
        // the same message in both tables counts once (the v1 row keeps the per-step token parts)
        if (hasV2) {
          const have = new Set(rows.map(r => r.id));
          let added = 0;
          for (const r of db.all('SELECT id, type, data, time_created FROM session_message WHERE session_id = ? AND time_created >= ? AND time_created < ? ORDER BY seq, time_created, id', meta.id, first, last)) {
            if (have.has(r.id)) continue;
            const row = fromV2(r, parts2);
            if (row) { rows.push(row); added++; }
          }
          if (added) {
            st.v2++;
            const at = r => r.data.time?.created ?? r.created;
            rows.sort((a, b) => at(a) - at(b));
          }
        }
        if (!rows.length) continue;
        const isLegacy = d => d.providerID === 'legacy' || d.model?.providerID === 'legacy';
        if (covered && rows.every(r => isLegacy(r.data))) { st.migratedSkipped++; continue; }
        if (migrated && !covered) st.migratedKept++;
        const vscode = /[\\/]\.kilo[\\/]worktrees[\\/]/.test(meta.directory || '') || rows.some(r => r.data.editorContext);
        const isSub = !!meta.parent_id;
        const s = split.session({ id: meta.id, cwd: meta.directory, parentId: meta.parent_id || null, isSub, entry: vscode ? 'vscode' : 'cli' });
        st.sessions++;
        for (const { data: d, created, parts } of rows) {
          const ts = d.time?.created ?? created;
          if (!migrated && ts < meta.time_created - 1000) continue; // copied by a fork: counted in the origin session
          if (covered && isLegacy(d)) continue;
          if (d.role === 'user') {
            let text = parts.filter(p => p.type === 'text' && !p.synthetic && !p.ignored && p.text).map(p => p.text).join('\n');
            if (isLegacy(d)) text = legacyText(text);
            const files = parts.some(p => p.type === 'file' && !p.synthetic);
            if (text.trim() || files) s.prompt(ts, text.trim() || '[file]'); else s.event(ts);
            continue;
          }
          if (d.role !== 'assistant') continue;
          const model = isLegacy(d) ? 'unknown' : d.modelID || 'unknown';
          const end = d.time?.completed >= ts ? d.time.completed : ts;
          s.event(ts);
          const text = parts.filter(p => p.type === 'text' && !p.synthetic).map(p => p.text).join('\n');
          if (!d.summary) s.reply(end, model, text); else s.event(end);
          if (d.error?.name === 'MessageAbortedError') s.interrupt(end);
          const steps = parts.filter(p => p.type === 'step-finish' && p.tokens);
          const add = (t, at, m, cost) => s.usage(at, m, { oneRequest: true,
            input: t.input || 0, output: (t.output || 0) + (t.reasoning || 0), reasoning: t.reasoning || 0,
            cacheRead: t.cache?.read || 0, cacheWrite: t.cache?.write || 0, usd: cost > 0 ? cost : undefined,
          });
          if (steps.length) for (const p of steps) add(p.tokens, p.time?.end || end, p.model?.modelID || model, p.cost);
          else if (d.tokens) add(d.tokens, end, model, d.cost);
          for (const p of parts) {
            if (p.type !== 'tool' || !p.tool) continue;
            const t0 = p.state?.time?.start || ts;
            s.tool(t0, TOOLS[p.tool] || p.tool, toolInput(p.state?.input || {}));
            if (p.state?.time?.end) s.event(p.state.time.end);
          }
        }
        s.end();
      }
    } catch (e) {
      st.unreadable++;
      notes.push(`Kilo database ${path.basename(file)} could not be read (${e.code || e.message}).`);
    } finally { db.close(); }
  }

  // Classic tasks: replayed after kilo.db so a task Kilo 7 continued (not just imported) is not lost.
  const indexes = new Map(classicRoots.map(r => [r.dir, taskIndex(r.dir)]));
  const loaded = [];
  for (const task of classic) {
    const data = readTask(task);
    if (!data) { st.unreadable++; continue; }
    loaded.push({ task, data, h: data.item || indexes.get(task.root.dir)?.get(task.id) || {}, start: data.ui[0]?.ts || 0 });
  }
  loaded.sort((a, b) => a.start - b.start);
  for (const { task, data, h } of loaded) {
    st.classic++;
    const parentId = h.parentTaskId || null;
    const s = split.session({ id: task.id, cwd: h.workspace || null, parentId, isSub: !!parentId, entry: task.root.entry });
    replayTask(s, data, { flavor: 'roo' });
    s.end();
  }

  const parts = split.result();
  const days = dataDays(parts);
  if (!dbFiles.length && !classicRoots.length) notes.push('Kilo Code data not found (kilo.db or the classic extension storage).');
  else if (!days.length) notes.push(`No Kilo Code activity in ${year}.`);
  if (st.migratedSkipped) notes.push(`${st.migratedSkipped} sessions imported into kilo.db from old Kilo/Roo tasks skipped: the original tasks are counted.`);
  if (st.migratedKept) notes.push(`${st.migratedKept} imported sessions counted from kilo.db (original tasks are gone); they have no token data.`);
  if (st.unreadable) notes.push(`${st.unreadable} Kilo files could not be read.`);
  if (st.badV1) notes.push(`${st.badV1} kilo.db messages (table message) had unreadable data and were skipped or taken from session_message.`);
  notes.push('kilo.db does not record whether a session came from the CLI or the editor; editor sessions are recognised only by editor context or Agent Manager worktrees.');
  return { parts, coverage: { firstDay: days[0] || null, logsFrom: null }, notes };
}
