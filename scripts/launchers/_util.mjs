// Small helpers shared by launcher modules (files starting with "_" are not loaded as plug-ins).
// Everything is read-only and tolerant: a missing table, column or file is reported, never thrown.
import fs from 'node:fs';
import path from 'node:path';
import { dayKey } from '../lib/common.mjs';

export const yearRange = year => [new Date(year, 0, 1).getTime(), new Date(year + 1, 0, 1).getTime()];

// Table names of an openDb() handle (Set).
export function tableSet(db) { try { return new Set(db.tables()); } catch { return new Set(); } }

// Column names of a table (Set; empty if the table is missing).
export function columnSet(db, table) {
  try { return new Set(db.all('select name from pragma_table_info(?)', table).map(r => r.name)); } catch { return new Set(); }
}

// Run a query; on error return [] and push a note instead of failing.
export function safeAll(db, notes, label, sql, ...params) {
  try { return db.all(sql, ...params); } catch (e) { notes.push(`${label}: ${String(e.message || e).split('\n')[0]}`); return []; }
}

// Timestamps come as epoch ms, epoch seconds, ISO strings or SQLite "YYYY-MM-DD HH:MM:SS[.fff]" (UTC).
export function toMs(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number' || typeof v === 'bigint') { const n = Number(v); return n > 1e12 ? n : n > 1e9 ? n * 1000 : null; }
  const s = String(v).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return toMs(Number(s));
  const iso = /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d(:\d\d(\.\d+)?)?$/.test(s) ? s.replace(' ', 'T') + 'Z' : s;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
}

export const day = ms => (ms ? dayKey(new Date(ms)) : null);

// Tracks first/last activity day inside the year.
export class Span {
  constructor(year) { [this.a, this.b] = yearRange(year); this.min = Infinity; this.max = -Infinity; }
  add(ms) { if (ms == null || ms < this.a || ms >= this.b) return false; if (ms < this.min) this.min = ms; if (ms > this.max) this.max = ms; return true; }
  get firstDay() { return Number.isFinite(this.min) ? day(this.min) : null; }
  get lastDay() { return Number.isFinite(this.max) ? day(this.max) : null; }
}

export function parseJson(s, fallback = null) {
  if (s == null) return fallback;
  if (typeof s === 'object') return s;
  try { return JSON.parse(String(s)); } catch { return fallback; }
}

export function readJsonFile(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

// First line of a (small or large) text file without reading all of it.
export function firstLine(file, max = 1 << 16) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(max);
    const n = fs.readSync(fd, buf, 0, max, 0);
    const s = buf.subarray(0, n).toString('utf8');
    const i = s.indexOf('\n');
    return i === -1 ? s : s.slice(0, i);
  } catch { return null; } finally { if (fd != null) try { fs.closeSync(fd); } catch {} }
}

export function listDir(dir) { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } }

// "~/x" → home/x; relative paths are left alone (they are relative to an unknown cwd).
export function expandHome(p, home) {
  if (typeof p !== 'string' || !p.trim()) return null;
  const s = p.trim();
  if (s === '~') return home;
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(home, s.slice(2));
  return s;
}

// Agent names used by launchers → collector ids (contract "Canonical ids").
const AGENT = {
  claude: 'claude', claudeagent: 'claude', claudecode: 'claude', claudesdk: 'claude', anthropic: 'claude',
  codex: 'codex', codexappserver: 'codex', openai: 'codex',
  gemini: 'gemini', geminicli: 'gemini', qwen: 'qwen', qwencode: 'qwen', opencode: 'opencode', glm: 'opencode',
  kilo: 'kilo', kilocode: 'kilo', cline: 'cline', roo: 'roo', roocode: 'roo', crush: 'crush', goose: 'goose',
  kimi: 'kimi', kimicode: 'kimi', grok: 'grok', grokbuild: 'grok', pi: 'pi', droid: 'droid', factorydroid: 'droid',
  copilot: 'copilot', githubcopilot: 'copilot', cursor: 'cursor', cursoragent: 'cursor', antigravity: 'antigravity',
  agy: 'antigravity', kiro: 'kiro', kirocli: 'kiro', zed: 'zed', warp: 'warp', aider: 'aider', amp: 'amp', windsurf: 'windsurf',
};
export function agentId(name) {
  if (!name) return null;
  const k = String(name).toLowerCase().replace(/^acp[-_]/, '').replace(/[^a-z0-9]/g, '');
  return AGENT[k] || null;
}

// "acp-voice-twin" → "Voice Twin"
export function labelFromId(id) {
  return String(id).replace(/^acp[-_]/i, '').split(/[-_\s]+/).filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join(' ');
}

// An agent without a collector of its own is one only if it ever ran a tool: a chat without tools is not an agent.
export const ranTools = parts => Object.values(parts).some(p => Object.keys(p.A.tools).length);

// Add a session id to a launcher's sessions Map (first launcher entry wins, a child flag sticks).
export function addSession(map, id, ref) {
  if (id == null || id === '') return;
  const k = String(id);
  const old = map.get(k);
  if (!old) map.set(k, ref);
  else if (ref.child && !old.child) old.child = true;
}
