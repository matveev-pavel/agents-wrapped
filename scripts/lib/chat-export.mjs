// Claude Wrapped: reads a claude.ai data export (Settings > Privacy > Export data).
// Accepts the downloaded .zip, the unzipped folder, or conversations.json itself.
// Read-only, and nothing leaves the computer.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { Builder } from './agg.mjs';
import { dayKey } from './common.mjs';

// ---------- minimal zip reader (stored and deflate entries, zip64 sizes) ----------
function readZip(file) {
  const buf = fs.readFileSync(file);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('not a zip file');
  let count = buf.readUInt16LE(eocd + 10), cdOff = buf.readUInt32LE(eocd + 16);
  const z64 = eocd - 20;
  if ((cdOff === 0xffffffff || count === 0xffff) && z64 >= 0 && buf.readUInt32LE(z64) === 0x07064b50) {
    const rec = Number(buf.readBigUInt64LE(z64 + 8));
    count = Number(buf.readBigUInt64LE(rec + 32)); cdOff = Number(buf.readBigUInt64LE(rec + 48));
  }
  const entries = new Map();
  for (let i = 0, p = cdOff; i < count && buf.readUInt32LE(p) === 0x02014b50; i++) {
    const method = buf.readUInt16LE(p + 10);
    let csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    let loc = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf8');
    for (let x = p + 46 + nlen; x < p + 46 + nlen + xlen;) {
      const id = buf.readUInt16LE(x), sz = buf.readUInt16LE(x + 2); let q = x + 4;
      if (id === 1) {
        if (usize === 0xffffffff) { usize = Number(buf.readBigUInt64LE(q)); q += 8; }
        if (csize === 0xffffffff) { csize = Number(buf.readBigUInt64LE(q)); q += 8; }
        if (loc === 0xffffffff) { loc = Number(buf.readBigUInt64LE(q)); }
      }
      x += 4 + sz;
    }
    entries.set(name, { method, csize, loc });
    p += 46 + nlen + xlen + clen;
  }
  const read = name => {
    const e = entries.get(name); if (!e) return null;
    const start = e.loc + 30 + buf.readUInt16LE(e.loc + 26) + buf.readUInt16LE(e.loc + 28);
    const raw = buf.subarray(start, start + e.csize);
    if (e.method === 0) return raw;
    if (e.method === 8) return zlib.inflateRawSync(raw);
    throw new Error(`unsupported zip compression in ${name}`);
  };
  return { names: [...entries.keys()], read };
}

function findFile(dir, base, depth = 3) {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const e of ents) if (e.isFile() && e.name === base) return path.join(dir, e.name);
  if (depth > 0) for (const e of ents) if (e.isDirectory()) { const f = findFile(path.join(dir, e.name), base, depth - 1); if (f) return f; }
  return null;
}

// Returns { conversations: [...], projects: [...] | null } from a zip, folder, or json path.
export function loadChatExport(input) {
  const p = path.resolve(input);
  if (!fs.existsSync(p)) throw new Error(`can't find ${p}`);
  const parse = (b, what) => { try { return JSON.parse(b.toString('utf8')); } catch (e) { throw new Error(`${what} isn't valid JSON (${e.message})`); } };
  const st = fs.statSync(p);
  if (st.isDirectory()) {
    const c = findFile(p, 'conversations.json');
    if (!c) throw new Error(`no conversations.json inside ${p}`);
    const pj = findFile(path.dirname(c), 'projects.json', 0);
    return { conversations: parse(fs.readFileSync(c), 'conversations.json'), projects: pj ? parse(fs.readFileSync(pj), 'projects.json') : null };
  }
  const head = Buffer.alloc(2); { const fd = fs.openSync(p, 'r'); fs.readSync(fd, head, 0, 2, 0); fs.closeSync(fd); }
  if (/\.zip$/i.test(p) || head.toString('latin1') === 'PK') {
    const z = readZip(p);
    const cn = z.names.find(n => /(^|\/)conversations\.json$/.test(n));
    if (!cn) throw new Error('this zip has no conversations.json. Is it the claude.ai data export?');
    const pn = z.names.find(n => /(^|\/)projects\.json$/.test(n));
    return { conversations: parse(z.read(cn), 'conversations.json'), projects: pn ? parse(z.read(pn), 'projects.json') : null };
  }
  const pj = path.join(path.dirname(p), 'projects.json');
  return { conversations: parse(fs.readFileSync(p), path.basename(p)), projects: fs.existsSync(pj) ? parse(fs.readFileSync(pj), 'projects.json') : null };
}

// The export's message text has appeared both as a top-level "text" field and as content[] blocks.
function messageText(m) {
  const parts = [];
  if (Array.isArray(m.content)) for (const b of m.content) if (b && b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
  if (parts.length) return parts.join('\n');
  if (typeof m.text === 'string') return m.text;
  return typeof m.content === 'string' ? m.content : '';
}

const CHAT_PROJECT = 'Claude app chats';
const senderOf = m => String(m.sender || m.role || m.author?.role || m.author || '').toLowerCase();

// Feeds the export through the builder every agent uses, plus a chat summary.
export function scanChatExport(input, year) {
  const { conversations, projects } = loadChatExport(input);
  const list = Array.isArray(conversations) ? conversations : Array.isArray(conversations?.conversations) ? conversations.conversations : [conversations];
  const builder = new Builder(year), A = builder.A;
  // What the file held, so a format we don't recognise is reported instead of read as zero.
  const seen = { conversations: 0, messages: 0, inYear: 0, years: {}, convKeys: null, msgKeys: null };
  const chat = { conversations: 0, messages: 0, artifacts: 0, attachments: 0, webSearches: 0, projects: 0, longest: null, firstDay: null, lastDay: null };

  for (const conv of list) {
    if (!conv || typeof conv !== 'object') continue;
    seen.conversations++; seen.convKeys ||= Object.keys(conv).slice(0, 12);
    const raw = (Array.isArray(conv.chat_messages) && conv.chat_messages) || (Array.isArray(conv.messages) && conv.messages) || [];
    seen.messages += raw.length; if (raw[0] && typeof raw[0] === 'object') seen.msgKeys ||= Object.keys(raw[0]).slice(0, 12);
    const all = raw.filter(m => m && typeof m === 'object')
      .map(m => ({ m, ts: Date.parse(m.created_at || m.updated_at || m.timestamp || conv.created_at) }))
      .filter(x => x.ts);
    for (const x of all) { const y = new Date(x.ts).getFullYear(); seen.years[y] = (seen.years[y] || 0) + 1; }
    const msgs = all.filter(x => new Date(x.ts).getFullYear() === year).sort((a, b) => a.ts - b.ts);
    seen.inYear += msgs.length;
    // a conversation the person said nothing in this year is not part of the story
    if (!msgs.some(({ m }) => /^(human|user)$/.test(senderOf(m)) && messageText(m).trim())) continue;
    const s = builder.session({ project: CHAT_PROJECT, entry: 'claude.ai' });
    for (const { m, ts } of msgs) {
      s.event(ts, 'msg');
      const sender = senderOf(m);
      const text = messageText(m).trim();
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b?.type !== 'tool_use') continue;
        if (/artifact/i.test(b.name || '') && (b.input?.command || 'create') === 'create') chat.artifacts++;
        if (/web_search/i.test(b.name || '')) { chat.webSearches++; A.webSearches++; }
      }
      chat.attachments += (m.attachments?.length || 0) + (m.files?.length || 0);
      const model = m.model || conv.model;
      if (sender === 'assistant') {
        chat.messages++;
        s.reply(ts, typeof model === 'string' && model ? model : false, text);
      } else if (sender === 'human' || sender === 'user') {
        chat.messages++;
        s.prompt(ts, text);
      }
    }
    s.end();
    chat.conversations++;
    if (!chat.longest || msgs.length > chat.longest.messages)
      chat.longest = { name: String(conv.name || '').trim().slice(0, 80) || 'Untitled chat', messages: msgs.length, date: dayKey(new Date(s.start)) };
  }
  const dayKeys = Object.keys(A.days).sort();
  chat.firstDay = dayKeys[0] || null; chat.lastDay = dayKeys.at(-1) || null;
  if (Array.isArray(projects)) chat.projects = projects.filter(p => !p?.created_at || new Date(p.created_at).getFullYear() === year).length;
  return { agg: A, minuteMap: builder.minuteMap, chat, seen };
}
