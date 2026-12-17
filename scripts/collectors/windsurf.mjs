// Windsurf (Cascade). Conversations are ~/.codeium/windsurf/cascade/<id>.pb (Windsurf Next: ~/.codeium/windsurf-next/):
// protobuf sealed with AES-GCM by the language server, with no public schema, and Cascade itself silently drops old chats.
// state.vscdb does not hold Cascade transcripts. So there is nothing to count locally: this collector only reports what it
// found. (Devin Desktop, Windsurf's new name since June 2026, writes separate ACP logs; they are not read here yet.)
import fs from 'node:fs';
import path from 'node:path';

export const id = 'windsurf';
export const label = 'Windsurf';

export async function collect(ctx) {
  const { year, paths: P } = ctx;
  const notes = [];
  let total = 0, thisYear = 0;
  for (const dir of ctx.homes('windsurf', ['windsurf', 'windsurf-next'].map(n => P.join('.codeium', n)))) {
    let names = [];
    try { names = fs.readdirSync(path.join(dir, 'cascade')).filter(n => n.endsWith('.pb')); } catch {}
    for (const n of names) {
      total++;
      try { if (new Date(fs.statSync(path.join(dir, 'cascade', n)).mtimeMs).getFullYear() === year) thisYear++; } catch {}
    }
  }
  const app = P.existing(['Windsurf', 'Windsurf - Next'].map(n => path.join(P.appSupport, n)));
  const devin = P.existing([path.join(P.appSupport, 'Devin', 'User', 'acp-events'), path.join(P.appSupport, 'Devin', 'User', 'acp-messages')]);
  if (total) notes.push(`Windsurf Cascade history is encrypted (${total} conversation files, ${thisYear} changed in ${year}): it cannot be read locally.`);
  else if (app.length) notes.push('Windsurf is installed, but its Cascade history is encrypted or absent: nothing to count locally.');
  else notes.push('No Windsurf data found.');
  if (devin.length) notes.push('Devin Desktop (renamed Windsurf) logs were found but are not read yet.');
  return { parts: {}, coverage: { firstDay: null, partial: false }, notes };
}
