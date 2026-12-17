// Recreates the synthetic Roo Code home: node test/fixtures/roo/make.mjs
// Tasks in VS Code's and Cursor's globalStorage/rooveterinaryinc.roo-cline/tasks/<id>/ (classic Cline format, Roo flavour).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.env.NODE_TEST_CONTEXT) process.exit(0);

const home = path.join(path.dirname(fileURLToPath(import.meta.url)), 'home');
fs.rmSync(home, { recursive: true, force: true });
const w = (p, v) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v, null, 1)); };
const gs = product => path.join(home, 'Library', 'Application Support', product, 'User', 'globalStorage', 'rooveterinaryinc.roo-cline');
// tokensIn = ALL input tokens, cache included (Roo); apiProtocol is set by newer versions.
const req = (ts, tokensIn, tokensOut, cacheWrites, cacheReads, extra = {}) =>
  ({ ts, type: 'say', say: 'api_req_started', text: JSON.stringify({ tokensIn, tokensOut, cacheWrites, cacheReads, cost: 0.01, ...extra }) });
const env = model => `<environment_details>\n# Current Mode\n<slug>code</slug>\n<name>💻 Code</name>\n<model>${model}</model>\n</environment_details>`;

function task(root, id, ui, apiHistory, item) {
  const d = path.join(root, 'tasks', id);
  w(path.join(d, 'ui_messages.json'), ui);
  w(path.join(d, 'api_conversation_history.json'), apiHistory);
  w(path.join(d, 'task_metadata.json'), { files_in_context: [] });
  w(path.join(d, 'history_item.json'), { id, number: 1, ts: ui.at(-1).ts, task: 'x', tokensIn: 0, tokensOut: 0, totalCost: 0, workspace: '/Users/alice/proj-a', mode: 'code', ...item });
}

// Task A: 2 prompts, 3 calls (last one cancelled), Read / Edit / Bash / new_task, a subtask result and a todo edit (not prompts)
const a = '2f6b2a0e-0000-4000-8000-000000000001', A = Date.UTC(2026, 1, 1, 10);
task(gs('Code'), a, [
  { ts: A, type: 'say', say: 'text', text: 'Add a health endpoint' },
  req(A + 1000, 7000, 150, 800, 5000, { apiProtocol: 'anthropic' }),      // uncached = 7000 − 800 − 5000 = 1200
  { ts: A + 2000, type: 'say', say: 'reasoning', text: 'thinking' },
  { ts: A + 3000, type: 'say', say: 'text', text: 'Let me read the file.' },
  { ts: A + 4000, type: 'ask', ask: 'tool', text: JSON.stringify({ tool: 'readFile', path: 'src/main.js' }) },
  { ts: A + 5000, type: 'say', say: 'tool', text: JSON.stringify({ tool: 'appliedDiff', path: 'src/main.js' }) },
  { ts: A + 6000, type: 'ask', ask: 'command', text: 'npm test' },
  { ts: A + 9000, type: 'say', say: 'command_output', text: 'ok' },
  { ts: A + 9500, type: 'say', say: 'tool', text: JSON.stringify({ tool: 'newTask', mode: 'ask', content: 'find TODOs' }) },
  { ts: A + 30000, type: 'say', say: 'subtask_result', text: 'Found 3 TODOs' },
  req(A + 31000, 7500, 90, 0, 7000, { apiProtocol: 'anthropic' }),
  { ts: A + 32000, type: 'say', say: 'completion_result', text: 'Done' },
  { ts: A + 60000, type: 'say', say: 'user_feedback', text: 'Now refactor it' },
  req(A + 61000, 7800, 5, 0, 7000, { apiProtocol: 'anthropic', cancelReason: 'user_cancelled' }),
  { ts: A + 62000, type: 'say', say: 'user_edit_todos', text: '[]' },
  { ts: A + 63000, type: 'ask', ask: 'resume_task', text: '' },
], [
  { role: 'user', content: [{ type: 'text', text: '<task>\nAdd a health endpoint\n</task>' }, { type: 'text', text: env('claude-sonnet-5-5') }], ts: A },
  { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'read_file', input: { path: 'src/main.js' } }], ts: A + 3000 },
], {});

// Task B: subtask of A (parentTaskId) on another model, OpenAI protocol
const b = '2f6b2a0e-0000-4000-8000-000000000002', B = A + 10000;
task(gs('Code'), b, [
  { ts: B, type: 'say', say: 'text', text: 'find TODOs' },
  req(B + 1000, 3000, 100, 0, 2000, { apiProtocol: 'openai' }),
  { ts: B + 2000, type: 'say', say: 'tool', text: JSON.stringify({ tool: 'searchFiles', path: '.', regex: 'TODO' }) },
  { ts: B + 3000, type: 'say', say: 'completion_result', text: 'Found 3 TODOs' },
], [{ role: 'user', content: [{ type: 'text', text: '<task>find TODOs</task>' }, { type: 'text', text: env('gpt-5.4') }], ts: B }], { parentTaskId: a, rootTaskId: a, mode: 'ask' });

// Task C: Roo in Cursor, an old version (no apiProtocol, tokensIn < cache → Cline semantics), no model tag
const c = '2f6b2a0e-0000-4000-8000-000000000003', C = Date.UTC(2026, 1, 3, 15);
task(gs('Cursor'), c, [
  { ts: C, type: 'say', say: 'text', text: 'Rename foo to bar' },
  req(C + 1000, 400, 50, 0, 1000),
  { ts: C + 2000, type: 'say', say: 'text', text: 'Renamed.' },
], [{ role: 'user', content: [{ type: 'text', text: '<task>Rename foo to bar</task>' }] }], { workspace: '/Users/alice/proj-b' });

// Task from 2025: outside the year
const o = '2f6b2a0e-0000-4000-8000-000000000004', O = Date.UTC(2025, 2, 1, 10);
task(gs('Code'), o, [{ ts: O, type: 'say', say: 'text', text: 'Old' }, req(O + 1000, 900, 9, 0, 0, { apiProtocol: 'anthropic' })],
  [{ role: 'user', content: [{ type: 'text', text: env('claude-sonnet-5-5') }], ts: O }], {});
w(path.join(gs('Code'), 'tasks', '_index.json'), { version: 1, updatedAt: A, entries: [] });
console.log('ok', home);
