// Recreates the synthetic Amp fixture: node test/fixtures/amp/make.mjs
//   home/.local/share/amp/threads/T-*.json  legacy local threads (Amp builds before 2026-03-31)
//     …001  current schema: usage on each assistant message, a Task subagent (parentToolUseId), a cancelled reply
//     …002  old schema: usageLedger events (input includes cache; the split is on the message they point at), an info message
//     …003  handoff child thread with create_file and an MCP tool
//     …004  2025 thread: dropped
//   home/.local/share/amp/history.jsonl  undated prompt texts (only noted)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const base = path.join(path.dirname(fileURLToPath(import.meta.url)), 'home', '.local', 'share', 'amp');
fs.rmSync(base, { recursive: true, force: true });
fs.mkdirSync(path.join(base, 'threads'), { recursive: true });
const ms = iso => Date.parse(iso);
const usage = (model, i, o, cw, cr, ts) => ({ model, inputTokens: i, outputTokens: o, cacheCreationInputTokens: cw, cacheReadInputTokens: cr, totalInputTokens: i + cw + cr, ...(ts ? { timestamp: ts } : {}) });
const user = (id, t, iso) => ({ role: 'user', messageId: id, content: [{ type: 'text', text: t }], meta: { sentAt: ms(iso) } });
const result = (id, ...ids) => ({ role: 'user', messageId: id, content: ids.map(x => ({ type: 'tool_result', toolUseID: x, run: { status: 'done', result: {} } })) });
const env = (uri, name) => ({ initial: { trees: [{ displayName: name, uri: `file://${uri}`, repository: { type: 'git', url: `https://github.com/alice/${name}`, ref: 'refs/heads/main' } }], platform: { os: 'darwin' } } });
const OPUS = 'claude-opus-4-5-20251101';
const done = { type: 'complete', stopReason: 'end_turn' }, toolStop = { type: 'complete', stopReason: 'tool_use' };

const T1 = 'T-aaaaaaaa-0000-4000-8000-000000000001';
const t1 = {
  v: 235, id: T1, created: ms('2026-02-10T10:00:00Z'), title: 'Fix flaky test', agentMode: 'smart', env: env('/home/alice/proj-a', 'proj-a'),
  messages: [
    user(0, 'fix the flaky test', '2026-02-10T10:00:00Z'),
    { role: 'assistant', messageId: 1, content: [{ type: 'thinking', thinking: '...' }, { type: 'text', text: 'Let me look.' }, { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { cmd: 'npm test' } }],
      state: toolStop, usage: usage(OPUS, 12, 150, 900, 11000, '2026-02-10T10:00:06.000Z') },
    result(2, 'toolu_1'),
    { role: 'assistant', messageId: 3, content: [{ type: 'tool_use', id: 'toolu_2', name: 'edit_file', input: { path: '/home/alice/proj-a/test/a.test.js', old_str: 'x', new_str: 'y' } },
      { type: 'tool_use', id: 'toolu_3', name: 'Task', input: { prompt: 'find usages', description: 'find usages' } }],
      state: toolStop, usage: usage(OPUS, 5, 90, 0, 12500, '2026-02-10T10:00:20.000Z') },
    { role: 'assistant', messageId: 4, parentToolUseId: 'toolu_3', content: [{ type: 'text', text: 'found 3' }], state: done, usage: usage('claude-haiku-4-5-20251001', 400, 30, 0, 0, '2026-02-10T10:00:25.000Z') },
    result(5, 'toolu_2', 'toolu_3'),
    { role: 'assistant', messageId: 6, content: [{ type: 'text', text: 'Fixed.' }], state: done, usage: usage(OPUS, 3, 20, 0, 13000, '2026-02-10T10:00:40.000Z') },
    user(7, 'thanks, now run lint', '2026-02-10T10:05:00Z'),
    { role: 'assistant', messageId: 8, content: [{ type: 'text', text: '' }], state: { type: 'cancelled' }, usage: usage(OPUS, 3, 5, 0, 13100, '2026-02-10T10:05:03.000Z') },
  ],
  relationships: [],
};

const T2 = 'T-aaaaaaaa-0000-4000-8000-000000000002';
const t2 = {
  v: 120, id: T2, created: ms('2026-01-15T08:00:00Z'), title: 'Old schema thread', env: env('/home/alice/proj-a', 'proj-a'),
  messages: [
    user(0, 'hello', '2026-01-15T08:00:00Z'),
    { role: 'assistant', messageId: 1, content: [{ type: 'text', text: 'hi' }], state: done,
      usage: { model: 'claude-sonnet-4-20250514', inputTokens: 10, outputTokens: 20, cacheCreationInputTokens: 100, cacheReadInputTokens: 200, totalInputTokens: 310 } },
    { role: 'info', messageId: 2, content: [{ type: 'summary', summary: 'context summary' }] },
  ],
  usageLedger: { events: [{ id: 'ev1', timestamp: '2026-01-15T08:00:04.000Z', model: 'claude-sonnet-4-20250514', credits: 1.25, tokens: { input: 310, output: 20 }, operationType: 'inference', fromMessageId: 0, toMessageId: 1 }] },
  relationships: [],
};

const T3 = 'T-aaaaaaaa-0000-4000-8000-000000000003';
const t3 = {
  v: 5, id: T3, created: ms('2026-02-10T11:00:00Z'), title: 'Continue lint work', env: env('/home/alice/proj-b', 'proj-b'),
  messages: [
    user(0, 'continue from handoff', '2026-02-10T11:00:00Z'),
    { role: 'assistant', messageId: 1, content: [{ type: 'text', text: 'ok' },
      { type: 'tool_use', id: 'toolu_9', name: 'create_file', input: { path: '/home/alice/proj-b/.eslintrc.json', content: '{}\n' } },
      { type: 'tool_use', id: 'toolu_10', name: 'mcp__linear__create_issue', input: { title: 'lint' } }],
      state: done, usage: usage('gpt-5', 50, 10, 0, 0, '2026-02-10T11:00:05.000Z') },
  ],
  relationships: [{ threadID: T1, type: 'handoff', role: 'parent', messageIndex: 7, createdAt: ms('2026-02-10T10:59:00Z'), comment: 'lint' }],
};

const T4 = 'T-aaaaaaaa-0000-4000-8000-000000000004';
const t4 = {
  v: 3, id: T4, created: ms('2025-06-01T08:00:00Z'), title: 'Last year', env: env('/home/alice/proj-a', 'proj-a'),
  messages: [user(0, 'old', '2025-06-01T08:00:00Z'), { role: 'assistant', messageId: 1, content: [{ type: 'text', text: 'old' }], state: done, usage: usage(OPUS, 5, 5, 0, 0, '2025-06-01T08:00:03.000Z') }],
  relationships: [],
};
for (const t of [t1, t2, t3, t4]) fs.writeFileSync(path.join(base, 'threads', `${t.id}.json`), JSON.stringify(t, null, 2) + '\n');
fs.writeFileSync(path.join(base, 'history.jsonl'), ['fix the flaky test', 'thanks, now run lint', 'a prompt typed after March 2026'].map(text => JSON.stringify({ text })).join('\n') + '\n');
console.log('wrote', base);
