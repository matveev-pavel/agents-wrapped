// Claude Code transcript scanner (worker thread). Read-only.
// Input (workerData): { year, files: [{ file, profile, via, isSub, sid, cwd, entry }], service: { [via]: [[regexSource, flags]] } }
// Output: { done: [{ profile, via, A, minuteMap, ids }…], failed, promptTimes: [[ts, cwd, sids, key]…] } (ids: session ids seen) — one aggregate per profile and via label, built with the shared
// Builder (scripts/lib/agg.mjs) so the numbers mean the same as in every other collector.
import { parentPort, workerData } from 'node:worker_threads';
import fs from 'node:fs';
import { Builder } from '../lib/agg.mjs';
import { dayKey, scoreReply } from '../lib/common.mjs';
import { promptKey } from './claude.mjs';

const { files, year, service = {} } = workerData;
// Launcher-injected "user" messages (Via servicePrompts), passed as [source, flags] pairs
const serviceRe = Object.fromEntries(Object.entries(service).map(([v, rs]) => [v, rs.map(([src, fl]) => new RegExp(src, fl))]));
const builders = new Map();
const builder = ({ profile, via }) => { const k = `${profile} ${via}`; let b = builders.get(k); if (!b) builders.set(k, b = Object.assign(new Builder(year), { profile, via })); return b; };
// Resumed and forked sessions copy earlier messages into a new file with the same message ids: count each once.
const seenMsgIds = new Set();
// Human-typed messages of main sessions as [time, folder, session ids, promptKey(text)]: prompts of history.jsonl are
// matched against them one by one, so a prompt that has a transcript is not added again from the history.
const promptTimes = [];

const PREFIX = Buffer.from('{"type":"');

// Human-typed text of a user message, or null for tool results / system noise.
function humanText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const parts = [];
  for (const b of content) {
    if (!b) continue;
    if (b.type === 'tool_result') return null;
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
  }
  if (!parts.length) return null;
  // The desktop app, the IDE extensions and SDK hosts add <system-reminder> / <ide_…> blocks; keep the rest.
  const human = parts.filter(t => !CONTEXT_PART.test(t));
  return human.length ? human.join('\n') : null;
}

const CONTEXT_PART = /^\s*<(?:system-reminder|ide_opened_file|ide_selection|ide_diagnostics)\b/;
const SYSTEM_PREFIXES = ['Caveat:', 'This session is being continued'];
// Wrappers Claude Code itself writes as a user message (tags found in the Claude Code 2.1 binary and in transcripts):
// command output, bash mode, hooks, notifications of background tasks, scheduled tasks, messages from other sessions
// and channels. Any other text that starts with a tag (`<button>` …) is a person's prompt.
const WRAPPER = /^<(?:command-(?:name|message|args|contents)|local-command-(?:stdout|stderr|caveat)|system-reminder|user-prompt-submit-hook|bash-(?:input|stdout|stderr)|task-notification|scheduled-task|user-memory-input|cross-session-message|teammate-message|session-context|channel|tick|ide_(?:opened_file|selection|diagnostics)|mcp-resource|fork-boilerplate)[\s>]/;

function handleLine(line, ctx) {
  const { b, s, isSub } = ctx;
  // Fast skip: metadata lines start with {"type":"<kind>" and are not messages.
  if (line.length > 12 && line.compare(PREFIX, 0, PREFIX.length, 0, PREFIX.length) === 0) {
    const head = line.subarray(9, 24).toString('latin1');
    if (!head.startsWith('user"') && !head.startsWith('assistant"')) return;
  }
  const str = line.toString('utf8');
  // User lines that carry tool results can be huge; only their timestamp matters.
  if (str.includes('"tool_result"') && !str.includes('"type":"assistant"')) {
    const i = str.lastIndexOf('"timestamp":"');
    if (i !== -1) s.event(Date.parse(str.slice(i + 13, i + 37)));
    if (str.includes('[Request interrupted by user')) s.interrupt(i !== -1 ? Date.parse(str.slice(i + 13, i + 37)) : null);
    return;
  }
  let o;
  try { o = JSON.parse(str); } catch { return; }
  if (o.type !== 'user' && o.type !== 'assistant') return;
  const ts = Date.parse(o.timestamp);
  if (!ts || !b.inYear(ts)) return;
  if (!s.cwd && o.cwd) s.cwd = o.cwd;
  // what the transcripts hold of a day, counted the way /stats counts it: every tool_use line, subagents included
  const logDays = (b.A.logDays ||= {}), day = dayKey(new Date(ts));
  logDays[day] ||= 0;
  if (o.version && !isSub) b.A.versions[o.version] = 1;

  if (o.type === 'assistant') {
    const m = o.message || {};
    const model = m.model;
    if (!model || model === '<synthetic>') { s.event(ts); return; }
    const id = m.id || o.uuid;
    const first = !seenMsgIds.has(id);
    const blocks = Array.isArray(m.content) ? m.content : [];
    logDays[day] += blocks.filter(x => x?.type === 'tool_use').length;
    if (first) {
      seenMsgIds.add(id);
      const u = m.usage || {};
      const cacheWrite = u.cache_creation_input_tokens || 0, cacheWrite1h = u.cache_creation?.ephemeral_1h_input_tokens || 0;
      const writes = (b.A.cacheWrites ||= [0, 0]);
      writes[0] += cacheWrite; writes[1] += cacheWrite1h;
      s.reply(ts, model, '');
      s.usage(ts, model, {
        input: u.input_tokens || 0, output: u.output_tokens || 0,
        cacheRead: u.cache_read_input_tokens || 0, cacheWrite, cacheWrite1h, oneRequest: true,
        webSearches: u.server_tool_use?.web_search_requests || 0,
      });
    } else s.event(ts);
    for (const blk of blocks) {
      if (!blk) continue;
      if (blk.type === 'text' && typeof blk.text === 'string') {
        if (!first && blk.text.length < 5) continue;
        scoreReply(b.A, blk.text);
      } else if (blk.type === 'tool_use') {
        s.tool(ts, blk.name || 'unknown', blk.input || {});
      }
    }
    return;
  }

  // user
  s.event(ts);
  if (isSub || o.isMeta || o.isCompactSummary || o.isVisibleInTranscriptOnly) return;
  const text = humanText(o.message?.content);
  if (text == null) return;
  const t = text.trim();
  if (!t) return;
  if (t.startsWith('[Request interrupted by user')) { s.interrupt(ts); return; }
  let prompt = t;
  const cmd = t.match(/<command-name>\s*(\/?[^<\s]+)\s*<\/command-name>/);
  if (cmd) {
    const name = cmd[1].startsWith('/') ? cmd[1] : '/' + cmd[1];
    const args = (t.match(/<command-args>([\s\S]*?)<\/command-args>/) || [])[1]?.trim();
    prompt = args ? `${name} ${args}` : name;
  }
  // Only input the transcript accounts for covers a history.jsonl line (claude.mjs): a prompt, or a bash-mode command
  // (typed by the person, written to the history as "!cmd", not counted as a prompt).
  const sids = o.sessionId && o.sessionId !== s.id ? [s.id, o.sessionId] : [s.id];
  const typed = key => promptTimes.push([ts, o.cwd || s.cwd || null, sids, promptKey(key)]);
  const bash = !cmd && t.match(/^<bash-input>([\s\S]*?)<\/bash-input>/);
  if (bash) { typed('!' + bash[1]); return; }
  if (SYSTEM_PREFIXES.some(p => t.startsWith(p))) return;
  if (!cmd && WRAPPER.test(t)) return;
  const pid = o.promptId || o.uuid;
  const dedupeKey = pid ? `${pid}:${t.length}` : null;
  const svc = serviceRe[ctx.via];
  if (svc?.length && svc.some(r => r.test(t))) { b.A.agentMessages = (b.A.agentMessages || 0) + 1; return; }
  typed(prompt);
  s.prompt(ts, prompt, { dedupeKey });
}

function processFile(f) {
  const b = builder(f);
  let size = 0;
  try { size = fs.statSync(f.file).size; } catch { return; }
  b.A.bytes += size;
  const s = b.session({ id: f.sid, cwd: f.cwd, entry: f.entry, isSub: f.isSub });
  const ctx = { b, s, isSub: f.isSub, via: f.via };
  const fd = fs.openSync(f.file, 'r');
  const CHUNK = 1 << 22;
  const buf = Buffer.allocUnsafe(CHUNK);
  let carry = null, pos = 0;
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, CHUNK, pos);
      if (n <= 0) break;
      pos += n;
      let data = buf.subarray(0, n);
      if (carry) { data = Buffer.concat([carry, data]); carry = null; }
      let start = 0;
      for (;;) {
        const nl = data.indexOf(10, start);
        if (nl === -1) { carry = Buffer.from(data.subarray(start)); break; }
        if (nl > start) handleLine(data.subarray(start, nl), ctx);
        start = nl + 1;
      }
    }
    if (carry && carry.length) handleLine(carry, ctx);
  } finally { fs.closeSync(fd); }
  s.end();
}

let failed = 0;
for (const f of files) {
  try { processFile(f); } catch { failed++; }
}
const done = [...builders.values()].map(b => { const r = b.result(); return { profile: b.profile, via: b.via, A: r.A, minuteMap: r.minuteMap, ids: r.ids || [] }; });
parentPort.postMessage({ done, failed, promptTimes });
