// Roo Code: VS Code extension `RooVeterinaryInc.roo-cline` (a Cline fork; the project is archived but installs keep
// their data). Tasks live in `<User>/globalStorage/<extension id>/tasks/<taskId>/` of every VS Code-family editor, or
// under the `roo-cline.customStoragePath` setting. Format: classic Cline (see _clinetasks.mjs), but tokensIn INCLUDES
// the cache, the model is only in the `<model>` tag of the environment details, and subtasks (new_task) are separate
// tasks with history_item.parentTaskId.
import path from 'node:path';
import { dataDays } from '../lib/agg.mjs';
import { Split } from '../lib/via.mjs';
import { extensionStorages, vscodeSetting, vscodeUserDirs } from './_vscode.mjs';
import { findTasks, readTask, replayTask, taskIndex } from './_clinetasks.mjs';

export const id = 'roo';
export const label = 'Roo Code';
export const brand = 'Roo Code';

// Known storage ids (the same list Kilo Code uses to import Roo tasks).
export const ROO_IDS = ['rooveterinaryinc.roo-cline', 'roovscode.roo-cline', 'roovscode.roo-code', 'rooveterinaryinc.roo-code', 'rooveterinaryinc.roo-code-nightly'];

export function rooRoots(P) {
  const roots = extensionStorages(P, ROO_IDS).map(x => ({ dir: x.dir, entry: 'vscode' }));
  for (const { user } of vscodeUserDirs(P)) {
    const custom = vscodeSetting(user, 'roo-cline.customStoragePath');
    if (custom && path.isAbsolute(custom) && P.exists(path.join(custom, 'tasks'))) roots.push({ dir: custom, entry: 'vscode' });
  }
  return roots;
}

export async function collect(ctx) {
  const { year, paths: P } = ctx;
  const split = new Split(ctx);
  const notes = [];
  const roots = rooRoots(P);
  const indexes = new Map(roots.map(r => [r.dir, taskIndex(r.dir)]));
  let unreadable = 0, unknownModel = 0;
  const loaded = [];
  for (const task of findTasks(roots)) {
    const data = readTask(task);
    if (!data) { unreadable++; continue; }
    const h = data.item || indexes.get(task.root.dir)?.get(task.id) || {};
    loaded.push({ task, data, h, start: data.ui[0]?.ts || 0 });
  }
  // Parents before subtasks, so a subtask inherits its parent's via label.
  loaded.sort((a, b) => a.start - b.start);
  for (const { task, data, h } of loaded) {
    const parentId = h.parentTaskId || null;
    const s = split.session({ id: task.id, cwd: h.workspace || null, parentId, isSub: !!parentId, entry: task.root.entry });
    replayTask(s, data, { flavor: 'roo' });
    s.end();
  }
  const parts = split.result();
  for (const r of Object.values(parts)) for (const day of Object.values(r.A.usage)) unknownModel += day.unknown?.msgs || 0;
  const days = dataDays(parts);
  if (!roots.length) notes.push('Roo Code storage not found in any VS Code-family editor.');
  else if (!days.length) notes.push(`No Roo Code activity in ${year}.`);
  if (unknownModel) notes.push(`${unknownModel} Roo Code replies without a model tag are counted as model "unknown".`);
  if (unreadable) notes.push(`${unreadable} Roo Code tasks could not be read.`);
  return { parts, coverage: { firstDay: days[0] || null, partial: false }, notes };
}
