// Recreates the synthetic GitHub Copilot home: node test/fixtures/copilot/make.mjs
//  - Copilot CLI: ~/.copilot/session-state/<id>/events.jsonl (schema of github/copilot-sdk session events)
//  - Copilot Chat in VS Code: Library/Application Support/Code{, - Insiders}/User/{workspaceStorage/<ws>/chatSessions, globalStorage/emptyWindowChatSessions}
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.env.NODE_TEST_CONTEXT) process.exit(0);

const home = path.join(path.dirname(fileURLToPath(import.meta.url)), 'home');
fs.rmSync(home, { recursive: true, force: true });
const wfile = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };

// ---------- Copilot CLI ----------
function cliSession(id, startIso, build) {
  const lines = [];
  let prev = null, n = 0, clock = Date.parse(startIso);
  const emit = (type, data, extra = {}, dt = 1000) => {
    const ev = { type, data, id: `${id.slice(0, 8)}-${++n}`, timestamp: new Date(clock += dt).toISOString(), parentId: prev, ...extra };
    prev = ev.id; lines.push(JSON.stringify(ev));
  };
  build(emit);
  wfile(path.join(home, '.copilot', 'session-state', id, 'events.jsonl'), lines.join('\n') + '\n');
  wfile(path.join(home, '.copilot', 'session-state', id, 'workspace.yaml'), `id: ${id}\ncwd: /Users/alice/proj-a\n`);
}
const usage = (i, o, cr, cw) => ({ requests: { count: 1, cost: 1 }, usage: { inputTokens: i, outputTokens: o, cacheReadTokens: cr, cacheWriteTokens: cw } });

// S1: 2 prompts (one interrupted) + an autopilot continuation (not a prompt), bash + edit, shutdown; resumed next day with a
// third prompt and a second shutdown whose totals include the first one.
cliSession('11111111-1111-4111-8111-111111111111', '2026-03-10T09:00:00.000Z', emit => {
  emit('session.start', { sessionId: '11111111-1111-4111-8111-111111111111', version: 1, producer: 'copilot-agent', copilotVersion: '1.0.128', startTime: '2026-03-10T09:00:00.000Z', selectedModel: 'claude-sonnet-5-5', context: { cwd: '/Users/alice/proj-a' } });
  emit('user.message', { content: 'Add a health endpoint', transformedContent: '<current_datetime>…</current_datetime>\nAdd a health endpoint', agentMode: 'interactive' });
  emit('assistant.turn_start', { turnId: '0' });
  emit('assistant.message', { messageId: 'am-1', content: '', model: 'claude-sonnet-5-5', outputTokens: 42, toolRequests: [{ toolCallId: 'tc-1', name: 'bash' }] });
  emit('tool.execution_start', { toolCallId: 'tc-1', toolName: 'bash', arguments: { command: 'ls src' }, model: 'claude-sonnet-5-5' });
  emit('tool.execution_complete', { toolCallId: 'tc-1', success: true });
  emit('assistant.message', { messageId: 'am-2', content: 'Editing src/main.js', model: 'claude-sonnet-5-5', outputTokens: 30, toolRequests: [{ toolCallId: 'tc-2', name: 'edit' }] });
  emit('tool.execution_start', { toolCallId: 'tc-2', toolName: 'edit', arguments: { path: '/Users/alice/proj-a/src/main.js', old_str: 'a', new_str: 'b' } });
  emit('tool.execution_complete', { toolCallId: 'tc-2', success: true });
  emit('assistant.message', { messageId: 'am-3', content: 'Done: added /health.', model: 'claude-sonnet-5-5', outputTokens: 12 });
  emit('assistant.turn_end', { turnId: '0' });
  emit('user.message', { content: 'Now refactor everything', agentMode: 'interactive' }, {}, 60000);
  emit('abort', { reason: 'user_initiated' });
  emit('user.message', { content: 'continue', isAutopilotContinuation: true, source: 'autopilot', agentMode: 'autopilot' });
  emit('session.shutdown', { shutdownType: 'routine', totalApiDurationMs: 9000, sessionStartTime: 0, codeChanges: { linesAdded: 1, linesRemoved: 1, filesModified: [] },
    modelMetrics: { 'claude-sonnet-5-5': usage(52000, 84, 40000, 9000) }, agentMetrics: { main: { modelMetrics: { 'claude-sonnet-5-5': usage(52000, 84, 40000, 9000) } } } });
  emit('session.resume', { resumeTime: '2026-03-11T09:00:00.000Z', context: { cwd: '/Users/alice/proj-a' } }, {}, 86400000);
  emit('user.message', { content: 'One more thing', agentMode: 'interactive' });
  emit('assistant.message', { messageId: 'am-4', content: 'Sure.', model: 'claude-sonnet-5-5', outputTokens: 16 });
  emit('session.shutdown', { shutdownType: 'routine', totalApiDurationMs: 9500, sessionStartTime: 0, codeChanges: { linesAdded: 1, linesRemoved: 1, filesModified: [] },
    modelMetrics: { 'claude-sonnet-5-5': usage(60000, 100, 45000, 9000) } });
});

// S2: a subagent (events with agentId in the same file), two models
cliSession('22222222-2222-4222-8222-222222222222', '2026-03-12T10:00:00.000Z', emit => {
  emit('session.start', { sessionId: '22222222-2222-4222-8222-222222222222', version: 1, producer: 'copilot-agent', startTime: '2026-03-12T10:00:00.000Z', selectedModel: 'gpt-5.4', context: { cwd: '/Users/alice/proj-b' } });
  emit('user.message', { content: 'Find all TODOs' });
  emit('assistant.message', { messageId: 'am-1', content: '', model: 'gpt-5.4', outputTokens: 20, toolRequests: [{ toolCallId: 'tc-t', name: 'task' }] });
  emit('tool.execution_start', { toolCallId: 'tc-t', toolName: 'task', arguments: { agent_type: 'explore', prompt: 'grep TODO' } });
  emit('subagent.started', { toolCallId: 'tc-t', agentName: 'explore', model: 'gpt-5.4-mini' });
  emit('user.message', { content: 'grep TODO' }, { agentId: 'agent-1' });
  emit('assistant.message', { messageId: 'sm-1', content: '', model: 'gpt-5.4-mini', outputTokens: 15, toolRequests: [{ toolCallId: 'tc-g', name: 'grep' }] }, { agentId: 'agent-1' });
  emit('tool.execution_start', { toolCallId: 'tc-g', toolName: 'grep', arguments: { pattern: 'TODO' } }, { agentId: 'agent-1' });
  emit('subagent.completed', { toolCallId: 'tc-t', agentName: 'explore', totalTokens: 5015, totalToolCalls: 1 });
  emit('assistant.message', { messageId: 'am-2', content: 'Found 3 TODOs.', model: 'gpt-5.4', outputTokens: 10 });
  emit('user.message', { content: 'Thanks, now fix them' });
  emit('assistant.message', { messageId: 'am-3', content: 'Fixed.', model: 'gpt-5.4', outputTokens: 8 });
  emit('session.shutdown', { shutdownType: 'routine', totalApiDurationMs: 5000, sessionStartTime: 0, codeChanges: { linesAdded: 0, linesRemoved: 0, filesModified: [] },
    modelMetrics: { 'gpt-5.4': usage(30000, 38, 20000, 0), 'gpt-5.4-mini': usage(5000, 15, 0, 0) } });
});

// S3: crashed (no shutdown) — only output tokens are known; a checkpoint-prefix record is not counted
cliSession('33333333-3333-4333-8333-333333333333', '2026-03-13T08:00:00.000Z', emit => {
  emit('session.start', { sessionId: '33333333-3333-4333-8333-333333333333', version: 1, producer: 'copilot-agent', startTime: '2026-03-13T08:00:00.000Z', context: { cwd: '/Users/alice/proj-a' } });
  emit('user.message', { content: 'Replayed from a rotated log' }, { checkpoint: true });
  emit('session.model_change', { newModel: 'claude-haiku-5-5' });
  emit('user.message', { content: 'Explain main.js' });
  emit('assistant.message', { messageId: 'am-1', content: 'It starts the server.', model: 'claude-haiku-5-5', outputTokens: 9 });
});

// S4: 2025, outside the year
cliSession('44444444-4444-4444-8444-444444444444', '2025-11-01T08:00:00.000Z', emit => {
  emit('session.start', { sessionId: '44444444-4444-4444-8444-444444444444', version: 1, startTime: '2025-11-01T08:00:00.000Z', context: { cwd: '/Users/alice/proj-a' } });
  emit('user.message', { content: 'Old prompt' });
  emit('assistant.message', { messageId: 'am-1', content: 'Old reply', model: 'gpt-5.4', outputTokens: 99 });
  emit('session.shutdown', { shutdownType: 'routine', totalApiDurationMs: 1, sessionStartTime: 0, codeChanges: {}, modelMetrics: { 'gpt-5.4': usage(9999, 99, 0, 0) } });
});

// ---------- Copilot Chat in VS Code ----------
const user = product => path.join(home, 'Library', 'Application Support', product, 'User');
const t0 = Date.UTC(2026, 3, 1, 10);
const md = value => ({ value, supportThemeIcons: false });
const tool = (toolId, callId, extra = {}) => ({ kind: 'toolInvocationSerialized', toolId, toolCallId: callId, invocationMessage: md('…'), isConfirmed: true, isComplete: true, source: { type: 'internal', label: 'Built-In' }, ...extra });
const copilot = { id: 'github.copilot.editsAgent', name: 'agent', extensionId: { value: 'GitHub.copilot-chat', _lower: 'github.copilot-chat' } };
const req1 = {
  requestId: 'request_1', timestamp: t0, message: { text: 'Add a health endpoint', parts: [] }, variableData: { variables: [] },
  response: [md('I will look at the project first.'),
    tool('copilot_findFiles', 'call_1', { startedAt: t0 + 2000, completedAt: t0 + 2500 }),
    tool('run_in_terminal', 'call_2', { toolSpecificData: { kind: 'terminal', commandLine: { original: 'npm test' } }, startedAt: t0 + 3000, completedAt: t0 + 9000 }),
    tool('runSubagent', 'call_3', { toolSpecificData: { kind: 'subagent', agentName: 'Explore' }, startedAt: t0 + 10000, completedAt: t0 + 14000 }),
    tool('copilot_readFile', 'call_4', { subAgentInvocationId: 'call_3' }),
    md('Done: added `/health`.')],
  modelState: { value: 1, completedAt: t0 + 20000 }, agent: copilot, modelId: 'copilot/claude-sonnet-5-5', completionTokens: 640, promptTokens: 18200, elapsedMs: 20000,
};
const req2 = { requestId: 'request_2', timestamp: t0 + 60000, message: { text: 'Now refactor everything', parts: [] }, variableData: { variables: [] }, response: [md('Starting')],
  modelState: { value: 2, completedAt: t0 + 65000 }, agent: copilot, modelId: 'copilot/claude-sonnet-5-5', completionTokens: 12, promptTokens: 18900, elapsedMs: 5000 };
const req3 = { requestId: 'request_3', timestamp: t0 + 120000, message: { text: 'Merge the branch', parts: [] }, variableData: { variables: [] }, response: [md('ok')],
  modelState: { value: 1 }, isSystemInitiated: true, requestSource: 'agentMerge', modelId: 'copilot/gpt-5.4', completionTokens: 5, promptTokens: 4000 };
const A = { version: 3, creationDate: t0, sessionId: 'aaaaaaaa-0000-4000-8000-00000000000a', requests: [req1, req2, req3] };
// Mutation log: initial state with a half-finished request 1, then sets and pushes.
const ws = path.join(user('Code'), 'workspaceStorage', '0a1b2c3d4e5f60718293a4b5c6d7e8f9');
wfile(path.join(ws, 'workspace.json'), JSON.stringify({ folder: 'file:///Users/alice/proj-a' }));
const log = [
  { kind: 0, v: { ...A, requests: [{ ...req1, response: req1.response.slice(0, 2), completionTokens: 100, promptTokens: 9000, modelState: { value: 0 } }] } },
  { kind: 1, k: ['requests', 0, 'completionTokens'], v: 640 },
  { kind: 1, k: ['requests', 0, 'promptTokens'], v: 18200 },
  { kind: 2, k: ['requests', 0, 'response'], v: req1.response.slice(2), i: 2 },
  { kind: 1, k: ['requests', 0, 'modelState'], v: req1.modelState },
  { kind: 1, k: [], v: 'ignored: empty path' },
  { kind: 2, k: ['requests'], v: [req2, req3] },
];
wfile(path.join(ws, 'chatSessions', `${A.sessionId}.jsonl`), log.map(l => JSON.stringify(l)).join('\n') + '\n');
// Extension transcript in Copilot CLI format: not a Copilot CLI session, must be ignored.
wfile(path.join(ws, 'GitHub.copilot-chat', 'transcripts', `${A.sessionId}.jsonl`), JSON.stringify({ type: 'user.message', data: { content: 'Add a health endpoint' }, id: 't', timestamp: new Date(t0).toISOString() }) + '\n');

// Old flat .json format; a stale shorter copy of the same session sits in another workspace.
const reqB = { requestId: 'request_1', timestamp: t0 - 86400000, message: { text: 'Explain main.js', parts: [] }, variableData: { variables: [] }, response: [md('It starts the server.')],
  modelState: { value: 1 }, agent: { id: 'github.copilot.default', extensionId: { value: 'GitHub.copilot-chat' } }, modelId: 'copilot/gpt-4.1', completionTokens: 9, promptTokens: 1200 };
const B = { version: 3, creationDate: t0 - 86400000, sessionId: 'bbbbbbbb-0000-4000-8000-00000000000b', requests: [reqB] };
wfile(path.join(ws, 'chatSessions', `${B.sessionId}.json`), JSON.stringify(B));
const ws2 = path.join(user('Code'), 'workspaceStorage', 'ffff0000ffff0000ffff0000ffff0000');
wfile(path.join(ws2, 'workspace.json'), JSON.stringify({ folder: 'file:///Users/alice/proj-c' }));
wfile(path.join(ws2, 'chatSessions', `${B.sessionId}.json`), JSON.stringify({ ...B, requests: [] }));

// Empty window
const C = { ...B, creationDate: t0 + 7 * 86400000, sessionId: 'cccccccc-0000-4000-8000-00000000000c', requests: [{ ...reqB, timestamp: t0 + 7 * 86400000, message: 'What is a monad?' }] };
wfile(path.join(user('Code'), 'globalStorage', 'emptyWindowChatSessions', `${C.sessionId}.jsonl`), JSON.stringify({ kind: 0, v: C }) + '\n');

// VS Code Insiders: per-model totals (agent host sessions) and a request to another extension's participant (skipped)
const D = { version: 3, creationDate: t0 + 10 * 86400000, sessionId: 'dddddddd-0000-4000-8000-00000000000d', requests: [
  { requestId: 'r1', timestamp: t0 + 10 * 86400000, message: { text: 'Summarize the repo' }, response: [md('A CLI tool.')], modelState: { value: 1 }, agent: copilot, modelId: 'copilot/auto',
    completionTokens: 200, promptTokens: 6000, modelTotals: [{ model: 'claude-sonnet-5-5', inputTokens: 10000, cachedTokens: 8000, outputTokens: 200 }] },
  { requestId: 'r2', timestamp: t0 + 10 * 86400000 + 60000, message: { text: '@other hello' }, response: [md('hi')], modelState: { value: 1 },
    agent: { id: 'other.chat', extensionId: { value: 'someone.other-chat' } }, modelId: 'copilot/gpt-5.4', completionTokens: 3, promptTokens: 100 },
] };
const wsI = path.join(user('Code - Insiders'), 'workspaceStorage', '1234');
wfile(path.join(wsI, 'workspace.json'), JSON.stringify({ folder: 'file:///Users/alice/proj-b' }));
wfile(path.join(wsI, 'chatSessions', `${D.sessionId}.jsonl`), JSON.stringify({ kind: 0, v: D }) + '\n');
console.log('ok', home);
