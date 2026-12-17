// Recreates the synthetic Gemini CLI home: node test/fixtures/gemini/make.mjs (output is committed).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// `node --test` also picks up this file; rewriting the fixture while the test reads it would race.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);

const HOME = path.join(path.dirname(fileURLToPath(import.meta.url)), 'home', '.gemini');
fs.rmSync(HOME, { recursive: true, force: true });
const chats = path.join(HOME, 'tmp', 'proj', 'chats');
const MAIN = 'a1b2c3d4-0000-4000-8000-000000000001', SUB = 'a1b2c3d4-0000-4000-8000-000000000002';
fs.mkdirSync(path.join(chats, MAIN), { recursive: true });
fs.writeFileSync(path.join(HOME, 'projects.json'), JSON.stringify({ projects: { '/Users/alice/proj': 'proj' } }));
fs.writeFileSync(path.join(HOME, 'tmp', 'proj', '.project_root'), '/Users/alice/proj');
const T = { model: 'gemini-3.1-pro-preview' };
// single-file JSON session (older Gemini CLI format)
fs.writeFileSync(path.join(chats, 'session-2026-06-10T10-00-a1b2c3d4.json'), JSON.stringify({
  sessionId: MAIN, projectHash: 'h', startTime: '2026-06-10T10:00:00.000Z', lastUpdated: '2026-06-10T10:05:00.000Z',
  messages: [
    { id: 'm0', timestamp: '2026-06-10T10:00:00.000Z', type: 'user', content: [{ text: '<session_context>\nOS: darwin\n</session_context>' }] },
    { id: 'm1', timestamp: '2026-06-10T10:00:01.000Z', type: 'user', content: [{ text: 'Refactor the config loader' }] },
    { id: 'm2', timestamp: '2026-06-10T10:00:05.000Z', type: 'gemini', content: '', ...T,
      thoughts: [{ subject: 'Plan', description: 'read first' }],
      tokens: { input: 1000, output: 40, cached: 800, thoughts: 10, tool: 5, total: 1055 },
      toolCalls: [{ id: 't1', name: 'read_file', args: { file_path: '/Users/alice/proj/config.ts' }, status: 'success' },
                  { id: 't2', name: 'run_shell_command', args: { command: 'git commit -am refactor' }, status: 'success' }] },
    { id: 'm3', timestamp: '2026-06-10T10:00:09.000Z', type: 'gemini', content: 'Done: config loader refactored.', ...T,
      tokens: { input: 1200, output: 30, cached: 1000, thoughts: 0, tool: 0, total: 1230 },
      toolCalls: [{ id: 't3', name: 'replace', args: { file_path: '/Users/alice/proj/config.ts', new_string: 'a\nb' } }] },
    { id: 'm4', timestamp: '2026-06-10T10:01:00.000Z', type: 'info', content: 'Request cancelled.' },
    { id: 'm5', timestamp: '2026-06-10T10:02:00.000Z', type: 'user', content: [{ text: '/stats' }] },
  ],
}));
// subagent chat (JSONL format) in chats/<parent>/
const j = rows => rows.map(r => JSON.stringify(r)).join('\n') + '\n';
fs.writeFileSync(path.join(chats, MAIN, 'session-sub.jsonl'), j([
  { sessionId: SUB, projectHash: 'h', startTime: '2026-06-10T10:00:02.000Z', kind: 'subagent' },
  { id: 's1', timestamp: '2026-06-10T10:00:02.000Z', type: 'user', content: [{ text: 'Investigate config usage' }] },
  { id: 's2', timestamp: '2026-06-10T10:00:03.000Z', type: 'gemini', content: 'Found 3 uses.', model: 'gemini-3-flash-preview',
    tokens: { input: 300, output: 20, cached: 0, thoughts: 0, tool: 0, total: 320 }, toolCalls: [{ id: 's3', name: 'grep_search', args: { pattern: 'config' } }] },
]));
// last year: dropped
fs.writeFileSync(path.join(chats, 'session-2025-06-10T10-00-old.json'), JSON.stringify({
  sessionId: 'old-1', startTime: '2025-06-10T10:00:00.000Z',
  messages: [{ id: 'o1', timestamp: '2025-06-10T10:00:00.000Z', type: 'user', content: [{ text: 'old' }] },
    { id: 'o2', timestamp: '2025-06-10T10:00:01.000Z', type: 'gemini', content: 'old', ...T, tokens: { input: 50, output: 5, cached: 0 } }],
}));
