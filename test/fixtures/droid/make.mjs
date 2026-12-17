// Recreates the synthetic Factory Droid home: node test/fixtures/droid/make.mjs
// ~/.factory/sessions/<cwd with non-alphanumerics as '-'>/<id>.jsonl + <id>.settings.json
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.env.NODE_TEST_CONTEXT) process.exit(0);

const home = path.join(path.dirname(fileURLToPath(import.meta.url)), 'home');
fs.rmSync(home, { recursive: true, force: true });
const root = path.join(home, '.factory', 'sessions');
const write = (cwd, id, lines, settings) => {
  const dir = path.join(root, cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  fs.writeFileSync(path.join(dir, `${id}.settings.json`), JSON.stringify(settings, null, 1));
};
const msg = (id, ts, role, content, extra = {}) => ({ type: 'message', id, timestamp: ts, message: { role, content, ...extra } });
const text = t => ({ type: 'text', text: t });
const reminder = '<system-reminder>\nModel: Claude Opus 4.5 [Anthropic]\n</system-reminder>';
const OPUS = { modelId: 'claude-opus-4-5-20251101' };

// S1: 2 prompts, Execute / Edit / Task, service messages that are not prompts, an unnamed assistant stub (not a model call)
const S1 = '11111111-1111-4111-8111-111111111111', W1 = '22222222-2222-4222-8222-222222222222';
write('/Users/alice/proj-a', S1, [
  { type: 'session_start', id: S1, title: 'fix the failing test', sessionTitle: 'fix the failing test', owner: 'alice', version: 2, cwd: '/Users/alice/proj-a' },
  msg('m1', '2026-03-02T09:00:00.000Z', 'user', [text(reminder), text('fix the failing test')]),
  msg('m2', '2026-03-02T09:00:05.000Z', 'assistant', [text('Running tests.'), { type: 'tool_use', id: 'toolu_01', name: 'Execute', input: { command: 'npm test', riskLevel: 'low' } }], OPUS),
  msg('m3', '2026-03-02T09:00:20.000Z', 'user', [{ type: 'tool_result', tool_use_id: 'toolu_01', content: '1 failing' }]),
  msg('m4', '2026-03-02T09:00:30.000Z', 'assistant', [{ type: 'tool_use', id: 'toolu_02', name: 'Edit', input: { file_path: '/Users/alice/proj-a/src/a.js', old_str: 'a', new_str: 'b' } }], OPUS),
  msg('m5', '2026-03-02T09:00:31.000Z', 'user', [{ type: 'tool_result', tool_use_id: 'toolu_02', content: 'ok' }]),
  msg('m6', '2026-03-02T09:00:40.000Z', 'assistant', [{ type: 'tool_use', id: 'toolu_03', name: 'Task', input: { subagent_type: 'worker', description: 'add changelog' } }], OPUS),
  msg('m7', '2026-03-02T09:02:00.000Z', 'user', [{ type: 'tool_result', tool_use_id: 'toolu_03', content: 'agentId: ' + W1 }]),
  msg('m7b', '2026-03-02T09:02:05.000Z', 'assistant', [text('')]),                                    // stub without modelId
  msg('m8', '2026-03-02T09:02:10.000Z', 'assistant', [text('Fixed.')], OPUS),
  { type: 'compaction_state', timestamp: '2026-03-02T09:02:11.000Z' },
  msg('m8b', '2026-03-02T09:05:00.000Z', 'user', [text('<system-reminder>\nTodo list updated\n</system-reminder>')]),   // service, not a prompt
  { ...msg('m8c', '2026-03-02T09:05:01.000Z', 'user', [text('/model')], { visibility: 'user_only' }), id: 'repl-tool-call:1' },
  msg('m9', '2026-03-02T09:10:00.000Z', 'user', [text('now add a changelog entry')]),
  msg('m10', '2026-03-02T09:10:05.000Z', 'assistant', [text('Done.')], OPUS),
], {
  model: 'custom:Claude-Opus-4.5-[Anthropic]-0', providerLock: 'anthropic', providerLockTimestamp: '2026-03-02T09:00:00.000Z',
  tokenUsage: { inputTokens: 1200, outputTokens: 800, cacheCreationTokens: 3000, cacheReadTokens: 40000, thinkingTokens: 300 },
  inclusiveTokenUsage: { inputTokens: 1500, outputTokens: 950, cacheCreationTokens: 3500, cacheReadTokens: 46000, thinkingTokens: 350 }, // parent + workers: never read
});
// W1: worker (subagent) of S1 — its first message is the task from the parent
write('/Users/alice/proj-a', W1, [
  { type: 'session_start', id: W1, title: 'Subagent type: worker', sessionTitle: 'worker: add changelog', owner: 'alice', callingSessionId: S1, callingToolUseId: 'toolu_03', version: 2, cwd: '/Users/alice/proj-a' },
  msg('w1', '2026-03-02T09:00:41.000Z', 'user', [text('Create CHANGELOG.md')]),
  msg('w2', '2026-03-02T09:01:50.000Z', 'assistant', [{ type: 'tool_use', id: 'toolu_w1', name: 'Create', input: { file_path: '/Users/alice/proj-a/CHANGELOG.md', content: '# Changelog\n' } }], { modelId: 'claude-sonnet-4-5-20250929' }),
], { model: 'claude-sonnet-4-5-20250929', tokenUsage: { inputTokens: 300, outputTokens: 150, cacheCreationTokens: 500, cacheReadTokens: 6000 } });

// S2: Factory Router (model "auto")
const S2 = '33333333-3333-4333-8333-333333333333';
write('/Users/alice/proj-b', S2, [
  { type: 'session_start', id: S2, title: 'explain repo', owner: 'alice', version: 2, cwd: '/Users/alice/proj-b' },
  msg('b1', '2026-03-05T12:00:00.000Z', 'user', 'explain this repo'),
  msg('b2', '2026-03-05T12:00:09.000Z', 'assistant', [text('It is a CLI.')], { modelId: 'glm-5.3' }),
], { model: 'auto', effectiveFactoryRouterModel: { modelId: 'glm-5.3' }, tokenUsage: { inputTokens: 900, outputTokens: 100 } });

// S3: 2025, outside the year
const S3 = '44444444-4444-4444-8444-444444444444';
write('/Users/alice/proj-b', S3, [
  { type: 'session_start', id: S3, title: 'old', owner: 'alice', version: 2, cwd: '/Users/alice/proj-b' },
  msg('o1', '2025-05-01T12:00:00.000Z', 'user', [text('old prompt')]),
  msg('o2', '2025-05-01T12:00:09.000Z', 'assistant', [text('old reply')], { modelId: 'glm-5.3' }),
], { model: 'glm-5.3', tokenUsage: { inputTokens: 99999, outputTokens: 999 } });
// S4: crosses New Year (local times, no Z: the year boundary is local midnight): 1 of 3 replies in 2025, so 2026 gets 2/3 of its running totals
const S4 = '55555555-5555-4555-8555-555555555555';
write('/Users/alice/proj-b', S4, [
  { type: 'session_start', id: S4, title: 'new year', owner: 'alice', version: 2, cwd: '/Users/alice/proj-b' },
  msg('n1', '2025-12-31T23:50:00.000', 'user', [text('start before midnight')]),
  msg('n2', '2025-12-31T23:55:00.000', 'assistant', [text('working')], { modelId: 'glm-5.3' }),
  msg('n3', '2026-01-01T00:05:00.000', 'assistant', [text('still working')], { modelId: 'glm-5.3' }),
  msg('n4', '2026-01-01T00:10:00.000', 'user', [text('continue after midnight')]),
  msg('n5', '2026-01-01T00:15:00.000', 'assistant', [text('done')], { modelId: 'glm-5.3' }),
], { model: 'glm-5.3', tokenUsage: { inputTokens: 3000, outputTokens: 600 } });
console.log('ok', home);
