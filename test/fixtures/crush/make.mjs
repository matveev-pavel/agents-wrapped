// Recreates the synthetic Crush fixture: node test/fixtures/crush/make.mjs   (schema.sql = final DDL of crush @15c8488)
//   home/.local/share/crush/projects.json   registry; entries are relative to the fixture home (real ones are absolute)
//   home/proj-a/.crush/crush.db             root session (bash, agent, view, Esc), subagent, title session,
//                                           user messages that are not prompts (!command, job report, hidden continuation)
//   home/proj-b/.crush/crush.db             local model (cost 0) with MCP tools (current and legacy names), a 2025 session
// Times in sessions/messages are Unix SECONDS. Crush keeps no token counts, only cumulative cost.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

if (process.env.NODE_TEST_CONTEXT) process.exit(0); // `node --test` also loads this file

const here = path.dirname(fileURLToPath(import.meta.url));
const home = path.join(here, 'home');
const ddl = fs.readFileSync(path.join(here, 'schema.sql'), 'utf8');
const SEC0 = Math.floor(Date.parse('2026-03-02T10:00:00Z') / 1000);
const OLD = Math.floor(Date.parse('2025-10-01T10:00:00Z') / 1000);

function makeDb(rel, fill) {
  const p = path.join(home, rel, '.crush', 'crush.db');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  for (const s of ['', '-wal', '-shm']) fs.rmSync(p + s, { force: true });
  const db = new DatabaseSync(p);
  db.exec(ddl);
  const addSession = db.prepare('INSERT INTO sessions (id,parent_session_id,title,prompt_tokens,completion_tokens,cost,updated_at,created_at) VALUES (?,?,?,?,?,?,?,?)');
  const addMsg = db.prepare('INSERT INTO messages (id,session_id,role,parts,model,model_name,provider,is_summary_message,created_at,updated_at,finished_at) VALUES (?,?,?,?,?,?,?,0,?,?,?)');
  fill({
    session: (...a) => addSession.run(...a),
    msg: (id, sid, role, parts, o = {}) => addMsg.run(id, sid, role, JSON.stringify(parts), o.model ?? null, o.modelName ?? null, o.provider ?? null,
      (o.base ?? SEC0) + (o.at ?? 0), (o.base ?? SEC0) + (o.at ?? 0), o.fin ?? null),
  });
  db.close();
}
const text = (s, extra = {}) => ({ type: 'text', data: { text: s, ...extra } });
const call = (id, name, input) => ({ type: 'tool_call', data: { id, name, input: JSON.stringify(input), provider_executed: false, finished: true, started_at_ms: (SEC0 + 5) * 1000 } });
const result = (id, name, content) => ({ type: 'tool_result', data: { tool_call_id: id, name, content, data: '', mime_type: '', metadata: '', is_error: false } });
const fin = (reason, at) => ({ type: 'finish', data: { reason, time: SEC0 + at } });
const sonnet = { model: 'claude-sonnet-5-5', modelName: 'Claude Sonnet 5.5', provider: 'anthropic' };

makeDb('proj-a', d => {
  // prompt_tokens / completion_tokens = last step only (context size), NOT spend; cost is cumulative incl. the subagent
  d.session('s-root', null, 'Fix the build', 5200, 140, 0.0425, SEC0 + 300, SEC0);
  d.msg('m1', 's-root', 'user', [text('Fix the build')], { at: 1 });
  d.msg('m2', 's-root', 'assistant', [{ type: 'reasoning', data: { thinking: '...', signature: '' } }, call('tc1', 'bash', { command: 'make build', description: 'Build' }), fin('tool_use', 6)], { ...sonnet, at: 2, fin: SEC0 + 6 });
  d.msg('m3', 's-root', 'tool', [result('tc1', 'bash', 'error: x')], { at: 7 });
  d.msg('m4', 's-root', 'assistant', [text('Let me look.'), call('tc2', 'agent', { prompt: 'find the failing file' }), call('tc3', 'view', { file_path: '/home/alice/proj-a/main.go' }), fin('tool_use', 12)], { ...sonnet, at: 8, fin: SEC0 + 12 });
  d.msg('m5', 's-root', 'tool', [result('tc2', 'agent', 'found it'), result('tc3', 'view', '...')], { at: 30 });
  d.msg('m6', 's-root', 'user', [{ type: 'shell_command', data: { command: 'git status', output: 'clean', exit_code: 0 } }], { at: 40 }); // `!git status`: not a prompt
  d.msg('m7', 's-root', 'user', [{ type: 'sub_agent_report', data: { label: 'bg-1', output: 'done', job: 'job-1' } }], { at: 50 }); // job report: not a prompt
  d.msg('m8', 's-root', 'user', [text('continue', { hidden: true })], { at: 55 }); // generated continuation: not a prompt
  d.msg('m9', 's-root', 'user', [text('Now add a test')], { at: 60 });
  d.msg('m10', 's-root', 'assistant', [text('Working on it'), fin('canceled', 70)], { ...sonnet, at: 61, fin: SEC0 + 70 }); // Esc
  d.session('m4$$tc2', 's-root', 'Subagent: find the failing file', 1800, 60, 0.0075, SEC0 + 28, SEC0 + 13);
  d.msg('c1', 'm4$$tc2', 'user', [text('find the failing file')], { at: 13 });
  d.msg('c2', 'm4$$tc2', 'assistant', [call('ctc1', 'grep', { pattern: 'FAIL' }), fin('tool_use', 20)], { model: 'claude-haiku-5-5', modelName: 'Claude Haiku 5.5', provider: 'anthropic', at: 14, fin: SEC0 + 20 });
  d.session('title-s-root', 's-root', 'Generate a title', 300, 12, 0.0001, SEC0 + 2, SEC0 + 1);
});
makeDb('proj-b', d => {
  const qwen = { model: 'qwen3-coder:30b', modelName: 'Qwen3 Coder 30B', provider: 'ollama' };
  d.session('s-b1', null, 'Review PR', 900, 40, 0.0, SEC0 + 4000, SEC0 + 3600);
  d.msg('b1', 's-b1', 'user', [text('Review PR')], { at: 3601 });
  d.msg('b2', 's-b1', 'assistant', [text('Checking.'), call('m1', 'mcp__github__get_pr', { number: 7 }), call('m2', 'mcp_github_list_comments', { number: 7 }), fin('end_turn', 3610)], { ...qwen, at: 3602, fin: SEC0 + 3610 });
  d.session('s-old', null, 'Old work', 900, 40, 0.5, OLD + 60, OLD);
  d.msg('o1', 's-old', 'user', [text('Old question')], { base: OLD, at: 1 });
  d.msg('o2', 's-old', 'assistant', [text('Old answer'), fin('end_turn', 0)], { ...sonnet, base: OLD, at: 5 });
});
const gdir = path.join(home, '.local', 'share', 'crush');
fs.mkdirSync(gdir, { recursive: true });
fs.writeFileSync(path.join(gdir, 'projects.json'), JSON.stringify({ projects: [
  { path: 'proj-b', data_dir: 'proj-b/.crush', last_accessed: '2026-03-02T11:00:00Z' },
  { path: 'proj-a', data_dir: 'proj-a/.crush', last_accessed: '2026-03-02T10:05:00Z' },
  { path: 'gone', data_dir: 'gone/.crush', last_accessed: '2026-01-02T10:05:00Z' },
] }, null, 2) + '\n');
console.log('wrote', home);
