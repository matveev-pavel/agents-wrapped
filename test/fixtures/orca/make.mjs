// Recreates the synthetic Orca home: node test/fixtures/orca/make.mjs (output is committed).
// userData = ~/Library/Application Support/orca:
//   profiles/local-default/profile-state.db — worktreeMeta is split into parts; the documents payload is stale and lacks
//     the add-search worktree (a reader that ignores the parts misses its sessions)
//   agent-session-domain.db — Chat UI: Codex chat (log in codex-accounts/acct1/home), Claude chat (claude-profiles/acct_c/home),
//     and a Devin chat (no collector) whose turns exist only in journal_items → collect()
//   terminal-pane-accounts.json/.jsonl — PTY Codex session; workspaceSession.sleepingAgentSessionsByPaneKey — PTY Claude session
//   managed-data-accounts/opencode/a1/data/opencode — OpenCode account home (agentHomes only)
//   agent-hooks/agent-identities.db — hook registry: a terminal Codex TUI session (CODEX_HOOK), as on a live Orca 1.4.313
// Plus a Codex session with an unknown id inside the add-search worktree (prefix), and direct Claude/Codex sessions.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

if (process.env.NODE_TEST_CONTEXT) process.exit(0);

const HOME = path.join(path.dirname(fileURLToPath(import.meta.url)), 'home');
fs.rmSync(HOME, { recursive: true, force: true });
const J = JSON.stringify, jl = rows => rows.map(r => J(r)).join('\n') + '\n';
const sha = s => createHash('sha256').update(s, 'utf8').digest('hex');
const T0 = Date.UTC(2026, 10, 3, 9, 0, 0), iso = ms => new Date(ms).toISOString();
const UD = path.join(HOME, 'Library', 'Application Support', 'orca');
const R = 'a1b2c3d4-0000-4000-8000-000000000001', REPO = '/Users/me/shop', WT_SEARCH = '/Users/me/wt/add-search';
const CODEX_CHAT = '0199a3b4-0000-7000-8000-000000000001', CODEX_PTY = '0199a3b4-0000-7000-8000-000000000002';
const CODEX_PREFIX = '0199a3b4-0000-7000-8000-000000000003', CODEX_DIRECT = '0199a3b4-0000-7000-8000-000000000004', CODEX_HOOK = '0199a3b4-0000-7000-8000-000000000005';
const CLAUDE_CHAT = '6f1e2d3c-0000-4000-8000-000000000001', CLAUDE_PTY = '6f1e2d3c-0000-4000-8000-000000000002', CLAUDE_DIRECT = '6f1e2d3c-0000-4000-8000-000000000003';

fs.mkdirSync(path.join(UD, 'profiles', 'local-default'), { recursive: true });
fs.mkdirSync(path.join(UD, 'managed-data-accounts', 'opencode', 'a1', 'data', 'opencode'), { recursive: true });
fs.writeFileSync(path.join(UD, 'managed-data-accounts', 'opencode', 'a1', 'data', 'opencode', '.gitkeep'), ''); // git keeps no empty dirs
fs.writeFileSync(path.join(UD, 'orca-profile-index.json'), J({ schemaVersion: 1, activeProfileId: 'local-default', profiles: [{ id: 'local-default', name: 'Personal', kind: 'local' }] }));
fs.writeFileSync(path.join(UD, 'orca-stats.json'), J({ schemaVersion: 1, events: [], aggregates: { totalAgentsSpawned: 12, totalPRsCreated: 2, totalAgentTimeMs: 7_200_000, countedPRs: [], firstEventAt: T0 } }));
fs.writeFileSync(path.join(UD, 'orca-usage-worktree-history.json'), J({ schemaVersion: 1, worktrees: [[`${R}::${REPO}`, 'main'], [`${R}::/Users/me/orca/workspaces/shop/removed`, 'removed']] }));
fs.writeFileSync(path.join(UD, 'terminal-pane-accounts.json'), J({ version: 1, generation: 'g1', panes: {} }));
fs.writeFileSync(path.join(UD, 'terminal-pane-accounts.jsonl'), '\n' + J(['g1', [['pty-1', { provider: 'codex', paneKey: 'tab-2:leaf-1', accountId: null, sessionId: CODEX_PTY }]]]) + '\n' + J(['g0', [['pty-x', { provider: 'codex', sessionId: 'stale-generation' }]]]) + '\n');

// ---------- profile-state.db ----------
const ps = new DatabaseSync(path.join(UD, 'profiles', 'local-default', 'profile-state.db'));
ps.exec(`CREATE TABLE profile_state_meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
CREATE TABLE profile_state_documents (domain TEXT PRIMARY KEY NOT NULL, payload TEXT NOT NULL, domain_version INTEGER NOT NULL, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL, content_hash TEXT NOT NULL);
CREATE TABLE profile_state_document_parts_meta (domain TEXT PRIMARY KEY NOT NULL, domain_version INTEGER NOT NULL, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL, content_hash TEXT NOT NULL, legacy_revision INTEGER);
CREATE TABLE profile_state_document_parts (domain TEXT NOT NULL, part_key TEXT NOT NULL, ordinal INTEGER NOT NULL, payload TEXT NOT NULL, content_hash TEXT NOT NULL, PRIMARY KEY (domain, part_key));
PRAGMA user_version = 3;`);
const REV = 5;
const doc = (domain, value) => { const p = J(value); ps.prepare('INSERT INTO profile_state_documents VALUES (?, ?, 1, ?, ?, ?)').run(domain, p, REV, T0, sha(p)); };
const split = (domain, value, stale) => {
  const p = J(value), legacy = J(stale ?? value);
  ps.prepare('INSERT INTO profile_state_documents VALUES (?, ?, 1, ?, ?, ?)').run(domain, legacy, REV, T0, sha(legacy));
  ps.prepare('INSERT INTO profile_state_document_parts_meta VALUES (?, 1, ?, ?, ?, ?)').run(domain, REV + 1, T0, sha(p), REV);
  Object.entries(value).forEach(([k, v], i) => ps.prepare('INSERT INTO profile_state_document_parts VALUES (?, ?, ?, ?, ?)').run(domain, J([k]), i * 65536, J(v), sha(J(v))));
};
doc('repos', [{ id: R, path: REPO, displayName: 'shop', kind: 'git', addedAt: T0 }]);
doc('settings', { workspaceDir: '/Users/me/orca/workspaces', nestWorkspaces: true });
const meta = {
  [`${R}::${REPO}`]: { displayName: 'main', lastActivityAt: T0 },
  [`${R}::${WT_SEARCH}`]: { displayName: 'add-search', createdWithAgent: 'codex', orcaCreatedAt: T0 + 600e3, orcaCreationSource: 'desktop', lastActivityAt: T0 + 900e3 },
};
split('worktreeMeta', meta, { [`${R}::${REPO}`]: meta[`${R}::${REPO}`] });
split('workspaceSession', {
  activeRepoId: R, tabsByWorktree: {},
  sleepingAgentSessionsByPaneKey: { 'tab-1:leaf-1': { paneKey: 'tab-1:leaf-1', tabId: 'tab-1', worktreeId: `${R}::${REPO}`, agent: 'claude',
    providerSession: { key: 'session_id', id: CLAUDE_PTY, cwd: REPO }, prompt: 'run the tests', state: 'done', capturedAt: T0 + 3000e3, updatedAt: T0 + 3000e3, origin: 'quit' } },
});
ps.close();

// ---------- agent-session-domain.db ----------
const ad = new DatabaseSync(path.join(UD, 'agent-session-domain.db'));
ad.exec(`CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL);
CREATE TABLE journal_items (session_id TEXT NOT NULL, epoch TEXT NOT NULL, item_id TEXT NOT NULL, ordinal INTEGER NOT NULL, kind TEXT, message_role TEXT, payload_json TEXT NOT NULL, PRIMARY KEY (session_id, epoch, item_id));
PRAGMA user_version = 2;`);
const record = (sessionId, provider, transport, nativeIds, home, cwd, at) => ad.prepare('INSERT INTO agent_session_records VALUES (?, ?)').run(sessionId, J({
  schemaVersion: 2, sessionId, provider, location: { executionHostId: 'local', workspaceId: `${R}::${cwd}`, workspaceKind: 'git-worktree' },
  providerHandleChain: nativeIds.map((nativeId, i) => ({ linkId: `l${i}`, handle: { transport, agent: provider, nativeId }, origin: i ? 'resumed' : 'created', observedAt: at })),
  accountHome: home, launchDirectory: cwd, conversationName: sessionId, lastTurn: { state: 'settled', outcome: 'completed', at: at + 60e3 }, createdAt: at, updatedAt: at + 60e3,
}));
record('chat_codex', 'codex', 'codex-app-server', [CODEX_CHAT], { variable: 'CODEX_HOME', path: '/Users/me/Library/Application Support/orca/codex-accounts/acct1/home' }, WT_SEARCH, T0 + 600e3);
record('chat_claude', 'claude', 'claude-sdk', ['6f1e2d3c-old-handle', CLAUDE_CHAT], { variable: 'CLAUDE_CONFIG_DIR', path: '/Users/me/Library/Application Support/orca/claude-profiles/acct_c/home' }, REPO, T0 + 1200e3);
record('chat_devin', 'devin', 'acp', ['devin-native-1'], null, REPO, T0 + 5000e3);
const item = (sid, n, body, at) => ad.prepare('INSERT INTO journal_items VALUES (?, ?, ?, ?, ?, ?, ?)').run(sid, 'e1', `${sid}-${n}`, n, body.kind, body.role || null, J({ itemId: `${sid}-${n}`, revision: 1, body, sequence: n, observedAt: at }));
item('chat_devin', 1, { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'Migrate the config loader' }] }, T0 + 5000e3);
item('chat_devin', 2, { kind: 'tool-call', toolName: 'shell' }, T0 + 5010e3);
item('chat_devin', 3, { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: 'Migrated.' }] }, T0 + 5020e3);
item('chat_devin', 4, { kind: 'turn', state: 'ended', outcome: 'completed', durationMs: 25000 }, T0 + 5025e3);
ad.close();

// ---------- agent-hooks/agent-identities.db ----------
fs.mkdirSync(path.join(UD, 'agent-hooks'), { recursive: true });
const ai = new DatabaseSync(path.join(UD, 'agent-hooks', 'agent-identities.db'));
ai.exec(`CREATE TABLE identities(orca_session_id TEXT PRIMARY KEY, agent TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE provider_links(execution_host TEXT, wsl_distro TEXT, agent TEXT, provider_session_id TEXT, locator TEXT,
  orca_session_id TEXT REFERENCES identities(orca_session_id), UNIQUE(execution_host, wsl_distro, agent, provider_session_id, locator));`);
ai.prepare('INSERT INTO identities VALUES (?, ?, ?)').run('469ff08b-0000-4000-8000-000000000001', 'codex', T0 + 6000e3);
ai.prepare('INSERT INTO provider_links VALUES (?, ?, ?, ?, ?, ?)').run('local', null, 'codex', CODEX_HOOK, '', '469ff08b-0000-4000-8000-000000000001');
ai.close();

// ---------- agent logs ----------
function codex(home, id, cwd, at, prompt) {
  const d = path.join(home, 'sessions', '2026', '11', '03'); fs.mkdirSync(d, { recursive: true });
  const rec = (ms, type, payload) => ({ timestamp: iso(ms), type, payload });
  fs.writeFileSync(path.join(d, `rollout-2026-11-03T09-00-00-${id}.jsonl`), jl([
    rec(at, 'session_meta', { id, timestamp: iso(at), cwd, originator: 'codex_cli_rs', cli_version: '0.200.0', source: 'cli' }),
    rec(at + 1, 'turn_context', { cwd, model: 'gpt-6.2-sol' }),
    rec(at + 10, 'event_msg', { type: 'user_message', message: prompt }),
    rec(at + 1000, 'event_msg', { type: 'agent_message', message: 'ok' }),
    rec(at + 2000, 'event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50 } } }),
  ]));
}
codex(path.join(UD, 'codex-accounts', 'acct1', 'home'), CODEX_CHAT, WT_SEARCH, T0 + 600e3, 'Add a search box');
codex(path.join(HOME, '.codex'), CODEX_PTY, REPO, T0 + 2000e3, 'Fix the cart rounding');
codex(path.join(HOME, '.codex'), CODEX_PREFIX, WT_SEARCH + '/web', T0 + 2500e3, 'Run the search tests');
codex(path.join(HOME, '.codex'), CODEX_DIRECT, REPO, T0 + 8000e3, 'Direct work in the main checkout');
codex(path.join(HOME, '.codex'), CODEX_HOOK, REPO, T0 + 6000e3, 'Launched by orca agent launch (codex-tui)');
function claude(home, id, cwd, at, prompt) {
  const d = path.join(home, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-')); fs.mkdirSync(d, { recursive: true });
  const b = { cwd, sessionId: id, version: '3.1.0', entrypoint: 'cli' };
  fs.writeFileSync(path.join(d, `${id}.jsonl`), jl([
    { type: 'user', ...b, timestamp: iso(at), uuid: id + 'u', message: { role: 'user', content: prompt } },
    { type: 'assistant', ...b, timestamp: iso(at + 5000), uuid: id + 'a', message: { id: id + 'm', model: 'claude-sonnet-5-5', role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 } } },
  ]));
}
claude(path.join(UD, 'claude-profiles', 'acct_c', 'home'), CLAUDE_CHAT, REPO, T0 + 1200e3, 'Explain the checkout flow');
claude(path.join(HOME, '.claude'), CLAUDE_PTY, REPO, T0 + 3000e3, 'Run the tests');
claude(path.join(HOME, '.claude'), CLAUDE_DIRECT, REPO, T0 + 9000e3, 'Direct question');
console.log('orca fixture written to', HOME);
