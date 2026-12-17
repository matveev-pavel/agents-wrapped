// Recreates the synthetic Cursor home: node --no-warnings test/fixtures/cursor/make.mjs (output is committed).
// IDE composer stack (state.vscdb), cursor-agent store stack (store.db) and agent transcripts. Fictional user alice.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// `node --test` also picks up this file; rewriting the fixture while the test reads it would race.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);

const root = join(dirname(fileURLToPath(import.meta.url)), 'home');
rmSync(root, { recursive: true, force: true });
const P = (rel) => { const p = join(root, rel); mkdirSync(dirname(p), { recursive: true }); return p; };
const W = (rel, text) => writeFileSync(P(rel), text);
const jl = (rows) => rows.map(r => JSON.stringify(r)).join('\n') + '\n';
const sha = (b) => createHash('sha256').update(b).digest('hex');
const md5 = (s) => createHash('md5').update(s).digest('hex');
const iso = (ms) => new Date(ms).toISOString();

// ====================== A. IDE: globalStorage/state.vscdb (composer stack) ======================
// macOS: ~/Library/Application Support/Cursor/User/globalStorage/state.vscdb
const G = 'Library/Application Support/Cursor/User/globalStorage/state.vscdb';
rmSync(P(G), { force: true });
const g = new DatabaseSync(P(G));
g.exec(`CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
        CREATE TABLE cursorDiskKV (key TEXT NOT NULL UNIQUE ON CONFLICT REPLACE, value BLOB);`);
const kv = g.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)');

const bubble = (o) => ({ _v: 3, isAgentic: true, tokenCount: { inputTokens: 0, outputTokens: 0 }, ...o });
function addComposer(c, bubbles) {
  const headers = bubbles.map(b => ({ bubbleId: b.bubbleId, type: b.type, ...(b.serverBubbleId ? { serverBubbleId: b.serverBubbleId } : {}) }));
  kv.run(`composerData:${c.composerId}`, JSON.stringify({ _v: 10, usageData: {}, ...c, fullConversationHeadersOnly: headers }));
  for (const b of bubbles) kv.run(`bubbleId:${c.composerId}:${b.bubbleId}`, JSON.stringify(b));
}
const WS = { id: 'a1b2c3d4', uri: { $mid: 1, fsPath: '/home/alice/proj-a', path: '/home/alice/proj-a', scheme: 'file' } };

// 1) Recent session (after 2025-09): every bubble has createdAt (ISO); agent mode; one subagent.
const C1 = 'aaaaaaaa-0000-4000-8000-000000000001', C1sub = 'aaaaaaaa-0000-4000-8000-0000000000a1';
const t1 = Date.UTC(2026, 10, 2, 9, 0, 0);
addComposer({ composerId: C1, name: 'Fix login bug', createdAt: t1, lastUpdatedAt: t1 + 90_000, status: 'completed', unifiedMode: 'agent', isAgentic: true,
  modelConfig: { modelName: 'claude-4.5-sonnet-thinking', maxMode: false }, contextTokensUsed: 52554, contextTokenLimit: 200000, contextUsagePercent: 26.3,
  totalLinesAdded: 12, totalLinesRemoved: 3, filesChangedCount: 1, workspaceIdentifier: WS,
  trackedGitRepos: [{ repoPath: '/home/alice/proj-a', branches: [{ branchName: 'main' }] }], subagentComposerIds: [C1sub] }, [
  bubble({ bubbleId: 'b1', type: 1, text: 'login fails with 500, please fix', createdAt: iso(t1),
    contextWindowStatusAtCreation: { percentageRemaining: 80, percentageRemainingFloat: 80.67, tokensUsed: 52554, tokenLimit: 200000 } }),
  bubble({ bubbleId: 'b2', type: 2, text: '', createdAt: iso(t1 + 5_000), modelInfo: { modelName: 'claude-4.5-sonnet-thinking' }, thinkingDurationMs: 2300,
    requestId: 'req-1', serverBubbleId: 's-b2', capabilityType: 15,
    toolFormerData: { name: 'read_file_v2', status: 'completed', params: '{"targetFile":"/home/alice/proj-a/auth.js"}', result: '{"contents":"..."}' } }),
  bubble({ bubbleId: 'b3', type: 2, text: '', createdAt: iso(t1 + 20_000), modelInfo: { modelName: 'claude-4.5-sonnet-thinking' },
    toolFormerData: { name: 'run_terminal_command_v2', status: 'completed', params: '{"command":"npm test"}', result: '{"output":"ok","exitCode":0}' } }),
  // the only place with real tokens (zero in 99.9% of bubbles)
  bubble({ bubbleId: 'b4', type: 2, text: 'Fixed: the session cookie was undefined.', createdAt: iso(t1 + 40_000), modelInfo: { modelName: 'claude-4.5-sonnet-thinking' },
    tokenCount: { inputTokens: 23022, outputTokens: 2801 }, timingInfo: { clientStartTime: 654927, clientRpcSendTime: t1 + 38_000, clientSettleTime: t1 + 40_000, clientEndTime: t1 + 40_000 } }),
]);
addComposer({ composerId: C1sub, name: 'Explore auth module', createdAt: t1 + 6_000, lastUpdatedAt: t1 + 18_000, status: 'completed', unifiedMode: 'agent',
  modelConfig: { modelName: 'composer-1' }, workspaceIdentifier: WS,
  subagentInfo: { subagentTypeName: 'explore', parentComposerId: C1, toolCallId: 'tc-77' } }, [
  bubble({ bubbleId: 'c1', type: 1, text: 'Find where sessions are created', createdAt: iso(t1 + 6_000) }),
  bubble({ bubbleId: 'c2', type: 2, text: 'Sessions are created in auth.js:42.', createdAt: iso(t1 + 17_000), modelInfo: { modelName: 'composer-1' } }),
]);

// 2) Old session (before 2025-09, outside the year): no bubble.createdAt; type 2 has timingInfo.clientRpcSendTime, type 1 has no time.
const C2 = 'bbbbbbbb-0000-4000-8000-000000000002';
const t2 = Date.UTC(2025, 7, 20, 12, 0, 0);
addComposer({ composerId: C2, name: 'Explain this regex', createdAt: t2, lastUpdatedAt: t2 + 30_000, status: 'completed', unifiedMode: 'chat', isAgentic: false,
  modelConfig: { modelName: 'gpt-5' }, contextTokensUsed: 1200, contextTokenLimit: 272000, workspaceIdentifier: WS }, [
  bubble({ _v: 2, bubbleId: 'd1', type: 1, text: 'explain /a+b?/', isAgentic: false }),
  bubble({ _v: 2, bubbleId: 'd2', type: 2, text: 'It matches one or more a, then b optionally.', isAgentic: false, modelInfo: { modelName: 'gpt-5' },
    timingInfo: { clientStartTime: 12345, clientRpcSendTime: t2 + 4_000, clientSettleTime: t2 + 9_000, clientEndTime: t2 + 9_000 } }),
]);

// 3) Session aborted by the user.
const C3 = 'cccccccc-0000-4000-8000-000000000003';
const t3 = Date.UTC(2026, 10, 9, 18, 30, 0);
addComposer({ composerId: C3, name: 'Refactor utils', createdAt: t3, lastUpdatedAt: t3 + 12_000, status: 'aborted', unifiedMode: 'agent', isAgentic: true,
  modelConfig: { modelName: 'gpt-5.2-codex-xhigh' }, workspaceIdentifier: WS }, [
  bubble({ bubbleId: 'e1', type: 1, text: 'refactor utils.js into modules', createdAt: iso(t3) }),
  bubble({ bubbleId: 'e2', type: 2, text: '', createdAt: iso(t3 + 8_000), modelInfo: { modelName: 'gpt-5.2-codex-xhigh' },
    toolFormerData: { name: 'edit_file_v2', status: 'cancelled', params: '{"relativeWorkspacePath":"utils.js"}' } }),
]);
// 4) Emptied composerData (Cursor cleared the conversation): it must not hide the full copy of the same session in a
//    transcript (flat layout below).
const C7 = '77777777-0000-4000-8000-000000000007', t7 = Date.UTC(2026, 10, 25, 8, 0, 0);
addComposer({ composerId: C7, name: 'Cleared chat', createdAt: t7, lastUpdatedAt: t7 + 60_000, status: 'completed', unifiedMode: 'agent', workspaceIdentifier: WS }, []);
// ItemTable: headers of all sessions (newer builds)
g.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run('composer.composerHeaders', JSON.stringify({ allComposers: [
  { type: 'head', composerId: C1, name: 'Fix login bug', lastUpdatedAt: t1 + 90_000, createdAt: t1, unifiedMode: 'agent', workspaceIdentifier: WS, subagentComposerIds: [C1sub] },
  { type: 'head', composerId: C1sub, name: 'Explore auth module', lastUpdatedAt: t1 + 18_000, createdAt: t1 + 6_000, unifiedMode: 'agent', workspaceIdentifier: WS,
    subagentInfo: { subagentTypeName: 'explore', parentComposerId: C1, toolCallId: 'tc-77' } },
  { type: 'head', composerId: C2, name: 'Explain this regex', lastUpdatedAt: t2 + 30_000, createdAt: t2, unifiedMode: 'chat', workspaceIdentifier: WS },
  { type: 'head', composerId: C3, name: 'Refactor utils', lastUpdatedAt: t3 + 12_000, createdAt: t3, unifiedMode: 'agent', workspaceIdentifier: WS },
] }));
g.close();

// workspaceStorage: workspace.json (hash -> project folder) + state.vscdb with composer.composerData
W('Library/Application Support/Cursor/User/workspaceStorage/a1b2c3d4/workspace.json', JSON.stringify({ folder: 'file:///home/alice/proj-a' }));
const ws = new DatabaseSync(P('Library/Application Support/Cursor/User/workspaceStorage/a1b2c3d4/state.vscdb'));
ws.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB); CREATE TABLE IF NOT EXISTS cursorDiskKV (key TEXT NOT NULL UNIQUE ON CONFLICT REPLACE, value BLOB)');
ws.prepare('INSERT INTO ItemTable VALUES (?,?)').run('composer.composerData', JSON.stringify({ allComposers: [
  { composerId: C1, name: 'Fix login bug', createdAt: t1, lastUpdatedAt: t1 + 90_000, unifiedMode: 'agent' },
  { composerId: C2, name: 'Explain this regex', createdAt: t2, lastUpdatedAt: t2 + 30_000, unifiedMode: 'chat' } ], selectedComposerIds: [C1] }));
ws.close();

// ====================== B. CLI cursor-agent: store stack ======================
// ~/.cursor/chats/<md5(cwd)>/<session-uuid>/{meta.json, store.db}
function makeStore(rel, { cwd, name, model, createdAt, leaves }) {
  const p = P(rel); rmSync(p, { force: true });
  const db = new DatabaseSync(p);
  db.exec('CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB); CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);');
  const ins = db.prepare('INSERT INTO blobs (id, data) VALUES (?, ?)');
  const frame = (hash, tag) => Buffer.concat([Buffer.from([tag, 0x20]), Buffer.from(hash, 'hex')]); // 34-byte protobuf frame
  const refs = [];
  for (const l of leaves) { const buf = Buffer.from(JSON.stringify(l)); const h = sha(buf); ins.run(h, buf); refs.push(frame(h, 0x0a)); }
  const rootBuf = Buffer.concat(refs); const rootId = sha(rootBuf); ins.run(rootId, rootBuf);
  const meta = { agentId: crypto.randomUUID(), latestRootBlobId: rootId, name, mode: 'auto-run', createdAt, lastUsedModel: model, isRunEverything: false };
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('0', Buffer.from(JSON.stringify(meta)).toString('hex')); // hex(UTF-8 JSON)
  db.close();
}
const cwdA = '/home/alice/proj-a', sidS = 'dddddddd-0000-4000-8000-000000000004', t4 = Date.UTC(2026, 10, 15, 7, 0, 0);
makeStore(`.cursor/chats/${md5(cwdA)}/${sidS}/store.db`, { cwd: cwdA, name: 'Add CLI flag', model: 'gpt-5.4-high', createdAt: t4, leaves: [
  { role: 'system', content: 'You are an AI coding assistant, powered by Composer.' },
  { role: 'user', content: [{ type: 'text', text: '<user_info>OS: linux</user_info>\n<user_query>\nadd a --verbose flag\n</user_query>' }] },
  { role: 'assistant', content: [{ type: 'text', text: 'Searching.' }, { type: 'tool-call', toolName: 'Grep', toolCallId: 'tc1', args: { pattern: 'argv', path: '/home/alice/proj-a' } }] },
  { role: 'tool', content: [{ type: 'tool-result', toolName: 'Grep', toolCallId: 'tc1', result: 'cli.js:3: process.argv' }] },
  { role: 'assistant', content: [{ type: 'text', text: 'Added --verbose.' }] },
] });
W(`.cursor/chats/${md5(cwdA)}/${sidS}/meta.json`, JSON.stringify({ schemaVersion: 1, createdAtMs: t4, hasConversation: true, updatedAtMs: t4 + 60_000, cwd: cwdA }));
// Empty session: meta.json only, no store.db (hasConversation: false)
const sidE = 'eeeeeeee-0000-4000-8000-000000000005';
W(`.cursor/chats/${md5(cwdA)}/${sidE}/meta.json`, JSON.stringify({ schemaVersion: 1, createdAtMs: t4 + 1000, hasConversation: false, updatedAtMs: t4 + 1500, cwd: cwdA }));
// ACP sessions (started by an external client over ACP): ~/.cursor/acp-sessions/<uuid>/{store.db,meta.json}
const sidP = 'ffffffff-0000-4000-8000-000000000006';
makeStore(`.cursor/acp-sessions/${sidP}/store.db`, { cwd: cwdA, name: 'ACP session', model: 'claude-4.5-opus-high', createdAt: t4 + 3_600_000, leaves: [
  { role: 'user', content: [{ type: 'text', text: '<user_query>\nsay pong\n</user_query>' }] }, { role: 'assistant', content: [{ type: 'text', text: 'pong' }] } ] });
W(`.cursor/acp-sessions/${sidP}/meta.json`, JSON.stringify({ schemaVersion: 1, cwd: cwdA, title: 'ACP session' }));

// ====================== C. transcripts (no times, tokens or model) ======================
// ~/.cursor/projects/<sanitized cwd>/agent-transcripts/<id>/<id>.jsonl; subagents: <id>/subagents/<subId>.jsonl; flat: <id>.jsonl
const proj = '.cursor/projects/home-alice-proj-a/agent-transcripts';
const um = (t) => ({ role: 'user', message: { content: [{ type: 'text', text: `<user_query>\n${t}\n</user_query>` }] } });
const am = (...parts) => ({ role: 'assistant', message: { content: parts } });
const tx = (t) => ({ type: 'text', text: t }), tu = (name, input) => ({ type: 'tool_use', name, input });
W(`${proj}/${sidS}/${sidS}.jsonl`, jl([ um('add a --verbose flag'), am(tx('Searching.'), tu('Grep', { pattern: 'argv' })), am(tx('Added --verbose.'), tu('StrReplace', { path: '/home/alice/proj-a/cli.js' })),
  am(tu('Subagent', { description: 'explore', prompt: 'find flags' })), { type: 'error', error: 'Provider Error (example)' } ]));
W(`${proj}/${sidS}/subagents/sub-0001.jsonl`, jl([ um('find flags'), am(tx('Flags live in cli.js.'), tu('Glob', { glob_pattern: '**/*.js' })) ]));
// flat layout; the <timestamp> tag dates it (file times do not survive git)
W(`${proj}/${C7}.jsonl`, jl([ { role: 'user', message: { content: [{ type: 'text', text: '<timestamp>2026-11-25T08:00:00Z</timestamp>\n<user_query>\nrename the config loader\n</user_query>' }] } }, am(tx('Renamed.')) ]));
W(`${proj}/${'99999999-0000-4000-8000-000000000009'}.jsonl`, jl([ { role: 'user', message: { content: [{ type: 'text', text: '<timestamp>2026-11-20T10:00:00Z</timestamp>\n<user_query>\nwhat does this do?\n</user_query>' }] } }, am(tx('It parses args.')) ]));

