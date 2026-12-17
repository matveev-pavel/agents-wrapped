// Recreates the synthetic Qwen Code home (0.30.x format): node test/fixtures/qwen/make.mjs (output is committed).
// All data is fictional (user alice).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// `node --test` also picks up this file; rewriting the fixture while the test reads it would race.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'home', '.qwen');
fs.rmSync(root, { recursive: true, force: true });

const S1 = '11111111-1111-4111-8111-111111111111'; // main session, proj-a
const S2 = '22222222-2222-4222-8222-222222222222'; // /branch fork of S1 (records carry forkedFrom)
const S3 = '33333333-3333-4333-8333-333333333333'; // sub-session started from VS Code, proj-b
const SUB = 'explore-7f3c';

const sanitize = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, '-'); // storage.ts getProjectDir -> sanitizeCwd
const dirA = path.join(root, 'projects', sanitize('/home/alice/proj-a'));
const dirB = path.join(root, 'projects', sanitize('/home/alice/proj-b'));

let n = 0;
const uid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
const iso = (m, s) => `2026-03-02T10:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.000Z`;

function writer(sessionId, cwd) {
  let prev = null;
  const out = [];
  const rec = (type, ts, extra = {}) => {
    const r = {
      uuid: uid(), parentUuid: prev, sessionId, timestamp: ts, type,
      provenance: type === 'user' ? 'real_user' : type === 'assistant' ? 'assistant_output' : type === 'tool_result' ? 'tool_result' : 'system',
      cwd, version: '0.30.6', gitBranch: 'main', ...extra,
    };
    prev = r.uuid;
    out.push(r);
    return r;
  };
  return { rec, out };
}

const api = (ts, model, id, input, output, cached, thoughts, extra = {}) => ({
  'event.name': 'qwen-code.api_response', 'event.timestamp': ts, response_id: `resp-${id}`, execution_id: `exec-${id}`,
  model, status_code: 200, duration_ms: 1500, input_token_count: input, output_token_count: output,
  cached_content_token_count: cached, thoughts_token_count: thoughts, total_token_count: input + output,
  prompt_id: 'p', auth_type: 'openai', ...extra,
});

// ---------- S1 ----------
const w1 = writer(S1, '/home/alice/proj-a');
const M = 'qwen3-coder-plus';
w1.rec('system', iso(0, 0), { subtype: 'slash_command', systemPayload: { phase: 'invocation', rawCommand: '/help' } });
w1.rec('user', iso(0, 5), { subtype: undefined, promptId: 'S1-p1', executionContext: { modelId: M, authType: 'openai', approvalMode: 'default' },
  message: { role: 'user', parts: [{ text: 'Fix the failing test' }] }, systemPayload: { displayText: 'Fix the failing test' } });
w1.rec('assistant', iso(0, 9), { model: M, message: { role: 'model', parts: [{ functionCall: { id: 'call-1', name: 'run_shell_command', args: { command: 'npm test', is_background: false } } }] },
  usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 80, thoughtsTokenCount: 20, cachedContentTokenCount: 800, totalTokenCount: 1280 }, contextWindowSize: 262144 });
w1.rec('system', iso(0, 9), { subtype: 'ui_telemetry', systemPayload: { uiEvent: api(iso(0, 9), M, 'a1', 1200, 80, 800, 20) } });
w1.rec('tool_result', iso(0, 12), { message: { role: 'user', parts: [{ functionResponse: { id: 'call-1', name: 'run_shell_command', response: { output: '1 failing' } } }] },
  toolCallResult: { callId: 'call-1', status: 'success', resultDisplay: '1 failing' } });
w1.rec('assistant', iso(0, 20), { model: M, message: { role: 'model', parts: [{ functionCall: { id: 'call-2', name: 'edit', args: { file_path: '/home/alice/proj-a/src/a.js', old_string: 'x', new_string: 'y' } } }] },
  usageMetadata: { promptTokenCount: 1500, candidatesTokenCount: 120, thoughtsTokenCount: 0, cachedContentTokenCount: 1200, totalTokenCount: 1620 } });
w1.rec('system', iso(0, 20), { subtype: 'ui_telemetry', systemPayload: { uiEvent: api(iso(0, 20), M, 'a2', 1500, 120, 1200, 0) } });
w1.rec('tool_result', iso(0, 25), { message: { role: 'user', parts: [{ functionResponse: { id: 'call-2', name: 'edit', response: { error: 'cancelled by user' } } }] },
  toolCallResult: { callId: 'call-2', status: 'cancelled' } });
w1.rec('assistant', iso(0, 30), { model: M, message: { role: 'model', parts: [{ text: 'Stopped as requested.' }] },
  usageMetadata: { promptTokenCount: 1700, candidatesTokenCount: 10, thoughtsTokenCount: 0, cachedContentTokenCount: 1500, totalTokenCount: 1710 } });
w1.rec('system', iso(0, 30), { subtype: 'ui_telemetry', systemPayload: { uiEvent: api(iso(0, 30), M, 'a3', 1700, 10, 1500, 0) } });
// background-task notification: type "user" but NOT a human prompt (subtype notification, provenance system)
w1.rec('user', iso(1, 0), { subtype: 'notification', provenance: 'system', message: { role: 'user', parts: [{ text: '<task-notification>...</task-notification>' }] },
  systemPayload: { displayText: 'Background task finished' } });
w1.rec('user', iso(5, 0), { promptId: 'S1-p2', executionContext: { modelId: M, authType: 'openai', approvalMode: 'default' },
  message: { role: 'user', parts: [{ text: 'Explore the repo layout' }] }, systemPayload: { displayText: 'Explore the repo layout' } });
const a4 = w1.rec('assistant', iso(5, 8), { model: M, message: { role: 'model', parts: [{ functionCall: { id: 'call-3', name: 'agent', args: { subagent_type: 'explore', description: 'Explore layout', prompt: '...' } } }] },
  usageMetadata: { promptTokenCount: 2000, candidatesTokenCount: 60, thoughtsTokenCount: 0, cachedContentTokenCount: 0, totalTokenCount: 2060 } });
w1.rec('system', iso(5, 8), { subtype: 'ui_telemetry', systemPayload: { uiEvent: api(iso(5, 8), M, 'a4', 2000, 60, 0, 0) } });
// request made by the subagent: recorded in the ROOT session file with subagent_* fields (this is the ONLY place its tokens are counted)
w1.rec('system', iso(5, 15), { subtype: 'ui_telemetry', systemPayload: { uiEvent: api(iso(5, 15), 'qwen3-coder-flash', 'a5', 900, 40, 0, 0, { subagent_name: 'explore', subagent_id: SUB, subagent_type: 'explore' }) } });
w1.rec('tool_result', iso(5, 30), { message: { role: 'user', parts: [{ functionResponse: { id: 'call-3', name: 'agent', response: { output: 'done' } } }] },
  toolCallResult: { callId: 'call-3', status: 'success' } });
w1.rec('user', iso(5, 40), { subtype: 'mid_turn_user_message', message: { role: 'user', parts: [{ text: 'also check tests dir' }] }, systemPayload: { displayText: 'also check tests dir' } });
w1.rec('system', iso(6, 0), { subtype: 'turn_result', promptId: 'S1-p2', systemPayload: { promptId: 'S1-p2', state: 'cancelled', cancelReason: 'user', startedAt: 1772445905000, cancelledAt: 1772446000000, endedAt: 1772446001000 } });
const s1 = w1.out;

// ---------- S2: /branch fork of S1 (first 3 records copied verbatim, sessionId rewritten, forkedFrom set) ----------
const w2 = writer(S2, '/home/alice/proj-a');
for (const r of s1.slice(0, 4)) {
  const c = { ...r, sessionId: S2, forkedFrom: { sessionId: S1, messageUuid: r.uuid } };
  w2.out.push(c);
}
const w2b = { ...w2 };
const own = { uuid: uid(), parentUuid: w2.out.at(-1).uuid, sessionId: S2, timestamp: iso(20, 0), type: 'user', provenance: 'real_user', cwd: '/home/alice/proj-a', version: '0.30.6',
  promptId: 'S2-p1', message: { role: 'user', parts: [{ text: 'Try a different approach' }] } };
w2.out.push(own);
const s2 = w2.out;

// ---------- S3: sub-session started by VS Code companion in proj-b ----------
const w3 = writer(S3, '/home/alice/proj-b');
w3.rec('system', iso(30, 0), { subtype: 'session_source', systemPayload: { sourceType: 'vscode' } });
w3.rec('system', iso(30, 0), { subtype: 'parent_session', systemPayload: { parentSessionId: S1 } });
w3.rec('user', iso(30, 5), { promptId: 'S3-p1', message: { role: 'user', parts: [{ text: 'Summarize README' }] } });
w3.rec('assistant', iso(30, 9), { model: 'qwen3.5-plus', message: { role: 'model', parts: [{ text: 'It is a demo.' }] },
  usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 30, thoughtsTokenCount: 5, cachedContentTokenCount: 0, totalTokenCount: 535 } });
// NOTE: no ui_telemetry in this session -> reader must fall back to assistant.usageMetadata
const s3 = w3.out;

const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const put = (p, content) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content); };
put(path.join(dirA, 'chats', `${S1}.jsonl`), jsonl(s1));
put(path.join(dirA, 'chats', `${S2}.jsonl`), jsonl(s2));
put(path.join(dirB, 'chats', `${S3}.jsonl`), jsonl(s3));

// background subagent transcript (+ sidecar): tokens here are ALREADY counted via api_response in S1 file -> do not add
const subDir = path.join(dirA, 'subagents', S1);
put(path.join(subDir, `agent-${SUB}.jsonl`), jsonl([
  { uuid: uid(), parentUuid: null, sessionId: S1, timestamp: iso(5, 10), type: 'assistant', cwd: '/home/alice/proj-a', version: '0.30.6', isSidechain: true, agentId: SUB, agentName: 'Explore',
    message: { role: 'model', parts: [{ text: 'Listing files' }] }, usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 40, cachedContentTokenCount: 0, totalTokenCount: 940 }, agentRunId: 'run-1', agentRound: 1 },
]));
put(path.join(subDir, `agent-${SUB}.meta.json`), JSON.stringify({ agentId: SUB, agentType: 'explore', description: 'Explore layout', parentSessionId: S1, toolUseId: 'call-3', parentAgentId: null, createdAt: iso(5, 9) }, null, 2));

// global monthly token ledger (written only when privacy.usageStatisticsEnabled != false). Alternative to summing api_response; do NOT sum both.
const ledger = [
  ['a1', S1, M, 'main', 1200, 80, 800, 20], ['a2', S1, M, 'main', 1500, 120, 1200, 0], ['a3', S1, M, 'main', 1700, 10, 1500, 0],
  ['a4', S1, M, 'main', 2000, 60, 0, 0], ['a5', S1, 'qwen3-coder-flash', 'explore', 900, 40, 0, 0],
].map(([id, sid, model, source, i, o, c, t], k) => ({ schemaVersion: 1, id: `led-${id}`, executionId: `exec-${id}`, timestamp: iso(k, 0), localDate: '2026-03-02', localMonth: '2026-03',
  sessionId: sid, model, authType: 'openai', source, inputTokens: i, outputTokens: o, cachedTokens: c, thoughtsTokens: t, totalTokens: i + o, apiDurationMs: 1500 }));
put(path.join(root, 'usage', 'token-usage-2026-03.jsonl'), jsonl(ledger));
// ---------- S5: like the live 0.30.6 run: the chat names the requested model (glm-5.1), the ledger the answering one
// (glm-5.3) and a background memory-extractor call that never reaches the chat. Tokens and model come from the ledger.
const S5 = '55555555-5555-4555-8555-555555555555';
const w5 = writer(S5, '/home/alice/proj-b');
w5.rec('user', '2026-03-03T09:00:00.000Z', { promptId: 'S5-p1', executionContext: { modelId: 'glm-5.1', authType: 'openai', approvalMode: 'yolo' },
  message: { role: 'user', parts: [{ text: 'Create hello.txt' }] } });
w5.rec('assistant', '2026-03-03T09:00:05.000Z', { model: 'glm-5.1', message: { role: 'model', parts: [{ text: 'Created.' }] },
  usageMetadata: { promptTokenCount: 111, candidatesTokenCount: 11, cachedContentTokenCount: 0, totalTokenCount: 122 } });
put(path.join(dirB, 'chats', `${S5}.jsonl`), jsonl(w5.out));
const led5 = [['b1', 'glm-5.3', 'main', 500, 30], ['b2', 'glm-5.3', 'managed-auto-memory-extractor', 200, 10]]
  .map(([id, model, source, i, o], k) => ({ schemaVersion: 1, id: `led-${id}`, executionId: `exec-${id}`, timestamp: `2026-03-03T09:00:0${4 + k}.000Z`,
    localDate: '2026-03-03', localMonth: '2026-03', sessionId: S5, model, authType: 'openai', source, inputTokens: i, outputTokens: o, cachedTokens: 0, thoughtsTokens: 0, totalTokens: i + o, apiDurationMs: 900 }));
fs.appendFileSync(path.join(root, 'usage', 'token-usage-2026-03.jsonl'), jsonl(led5));

// ---------- S6: no ledger rows; api_response events only in the <sid>.telemetry.json sidecar (they win over usageMetadata)
const S6 = '66666666-6666-4666-8666-666666666666';
const w6 = writer(S6, '/home/alice/proj-b');
w6.rec('user', '2026-03-04T09:00:00.000Z', { promptId: 'S6-p1', message: { role: 'user', parts: [{ text: 'List the files' }] } });
w6.rec('assistant', '2026-03-04T09:00:05.000Z', { model: M, message: { role: 'model', parts: [{ text: 'Two files.' }] },
  usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, cachedContentTokenCount: 0, totalTokenCount: 110 } });
put(path.join(dirB, 'chats', `${S6}.jsonl`), jsonl(w6.out));
put(path.join(dirB, 'chats', `${S6}.telemetry.json`), jsonl([
  { uuid: uid(), parentUuid: null, sessionId: S6, timestamp: '2026-03-04T09:00:05.000Z', type: 'system', subtype: 'ui_telemetry', cwd: '/home/alice/proj-b', version: '0.30.6',
    systemPayload: { uiEvent: api('2026-03-04T09:00:05.000Z', M, 'c1', 300, 20, 0, 0) } },
]));

// a session from last year: dropped
const w4 = writer('44444444-4444-4444-8444-444444444444', '/home/alice/proj-a');
w4.rec('user', '2025-05-01T10:00:00.000Z', { message: { role: 'user', parts: [{ text: 'old prompt' }] } });
w4.rec('assistant', '2025-05-01T10:00:05.000Z', { model: M, message: { role: 'model', parts: [{ text: 'old' }] } });
w4.rec('system', '2025-05-01T10:00:05.000Z', { subtype: 'ui_telemetry', systemPayload: { uiEvent: api('2025-05-01T10:00:05.000Z', M, 'old', 999, 9, 0, 0) } });
put(path.join(dirA, 'chats', '44444444-4444-4444-8444-444444444444.jsonl'), jsonl(w4.out));
