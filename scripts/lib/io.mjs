// Read-only helpers shared by collectors: streaming lines from plain / .gz / .zst files, safe JSON,
// directory walks and SQLite with fallbacks. Nothing here ever writes into a tool's data directory.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { PassThrough, pipeline } from 'node:stream';

const hasZstd = typeof zlib.createZstdDecompress === 'function'; // Node 22.15+ / 23.8+

// Async iterator over text lines of a file. Handles .gz and .zst (built-in zstd if Node has it, else `zstd -dc`).
// A file that vanishes or a truncated archive ends the iteration instead of crashing the run; the reason is put
// in stats.readError (if a stats object is given) so a collector can fall back to another copy of the session.
export async function* readLines(file, stats = null) {
  const out = new PassThrough();
  const done = err => { if (err) { if (stats) stats.readError = err.code || err.message || String(err); } };
  let child = null, exited = null;
  const zst = file.endsWith('.zst') || file.endsWith('.zstd');
  if (zst && !hasZstd) {
    child = spawn('zstd', ['-dc', file], { stdio: ['ignore', 'pipe', 'ignore'] });
    exited = new Promise(res => child.on('close', code => res(code)));
    child.on('error', e => { done(e); out.destroy(e); });
    pipeline(child.stdout, out, done);
  } else {
    const chain = [fs.createReadStream(file)];
    if (zst) chain.push(zlib.createZstdDecompress());
    else if (file.endsWith('.gz')) chain.push(zlib.createGunzip());
    pipeline(...chain, out, done);
  }
  const rl = readline.createInterface({ input: out, crlfDelay: Infinity });
  let complete = false;
  try { for await (const line of rl) yield line; complete = true; }
  catch (e) { done(e); /* keep what we got */ }
  finally {
    rl.close(); out.destroy();
    if (child) {
      // read to the end: the exit code tells whether the archive was whole; stopped early: just stop zstd
      if (complete) { const code = await exited; if (code) done(Object.assign(new Error(`zstd exited with ${code}`), { code: 'ZSTD_EXIT' })); }
      else child.kill();
    }
  }
}

// Parsed JSON lines; bad lines are skipped and counted in stats.bad (if given).
export async function* readJsonl(file, stats = null) {
  for await (const line of readLines(file, stats)) {
    if (!line || line.charCodeAt(0) !== 123 /* { */ && line.trim()[0] !== '{') continue;
    try { yield JSON.parse(line); } catch { if (stats) stats.bad = (stats.bad || 0) + 1; }
  }
}

export function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

// Decompress a zstd buffer (e.g. blobs inside SQLite). Returns Buffer or null.
export function zstdDecompress(buf) {
  if (!buf) return null;
  if (typeof zlib.zstdDecompressSync === 'function') { try { return zlib.zstdDecompressSync(buf); } catch { return null; } }
  const r = spawnSync('zstd', ['-dc'], { input: buf, maxBuffer: 1 << 30 });
  return r.status === 0 ? r.stdout : null;
}

// Recursively list files under dir matching a predicate (name, fullPath) → bool. Missing dir → [].
export function walk(dir, pred = () => true, { maxDepth = 12, followSymlinks = false } = {}) {
  const out = [];
  const go = (d, depth) => {
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      let isDir = e.isDirectory(), isFile = e.isFile();
      if (e.isSymbolicLink() && followSymlinks) { try { const s = fs.statSync(p); isDir = s.isDirectory(); isFile = s.isFile(); } catch {} }
      if (isDir && depth < maxDepth) go(p, depth + 1);
      else if (isFile && pred(e.name, p)) out.push(p);
    }
  };
  go(dir, 0);
  return out;
}

export const mtime = f => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };

// ---------- SQLite ----------
// openDb(file) → { all(sql, ...params) → rows[], get(sql, ...params) → row|undefined, close() } | null
// 1) node:sqlite (Node 22.13+) read-only; 2) if the DB is locked by a running app, a temp copy (+ -wal/-shm);
// 3) without node:sqlite: the `sqlite3` CLI in -readonly -json mode (macOS ships it; most Linux distros too).
let sqliteMod;
async function nodeSqlite() {
  if (sqliteMod !== undefined) return sqliteMod;
  try {
    const emit = process.emitWarning; process.emitWarning = () => {}; // silence ExperimentalWarning
    try { sqliteMod = await import('node:sqlite'); } finally { process.emitWarning = emit; }
  } catch { sqliteMod = null; }
  return sqliteMod;
}

// One temp copy per database per run (copy-on-write clone where the filesystem supports it, e.g. APFS/btrfs),
// removed when the process exits.
const copies = new Map();
process.once('exit', () => { for (const c of copies.values()) { try { fs.rmSync(c.dir, { recursive: true, force: true }); } catch {} } });
function copyToTemp(file) {
  let c = copies.get(file);
  if (!c) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-wrapped-db-'));
    const dst = path.join(dir, path.basename(file));
    // Consistent if the main file did not change and the WAL was not restarted (checkpoint) while we copied:
    // appends to the WAL are fine, SQLite ignores a half-written last frame by its checksum.
    const walSalt = () => { try { const fd = fs.openSync(file + '-wal', 'r'); const b = Buffer.alloc(8); const n = fs.readSync(fd, b, 0, 8, 16); fs.closeSync(fd); return n === 8 ? b.toString('hex') : '-'; } catch { return '-'; } };
    const sig = () => { let m = '-'; try { const st = fs.statSync(file); m = `${st.size}:${st.mtimeMs}`; } catch {} return `${m}|${walSalt()}|${fs.existsSync(file + '-journal') ? 'j' : ''}`; };
    // A running app may checkpoint or commit while we copy: retry until the files look the same before and after.
    let stable = false;
    for (let attempt = 0; attempt < 8 && !stable; attempt++) {
      const before = sig();
      let copied = true;
      for (const suf of ['', '-wal', '-shm', '-journal']) {
        try { fs.rmSync(dst + suf, { force: true }); } catch {}
        if (!fs.existsSync(file + suf)) continue;
        // macOS: Node's FICLONE falls back to a full copy; `cp -c` makes an APFS clone instantly
        if (process.platform === 'darwin' && spawnSync('/bin/cp', ['-c', file + suf, dst + suf]).status === 0) continue;
        // the database and its WAL/journal are required; a missing -shm is rebuilt by SQLite
        try { fs.copyFileSync(file + suf, dst + suf, fs.constants.COPYFILE_FICLONE); } catch { if (suf !== '-shm' && fs.existsSync(file + suf)) copied = false; }
      }
      stable = copied && sig() === before;
      if (!stable) spawnSync(process.execPath, ['-e', `setTimeout(()=>{},${100 * (attempt + 1)})`]); // back off before the next try
    }
    if (!stable) {
      process.stderr.write(`warning: ${file} kept being rewritten while it was copied; skipped (run again when the app is idle)\n`);
      fs.rmSync(dir, { recursive: true, force: true });
      return null;
    }
    c = { dir, dst }; copies.set(file, c);
  }
  return { dst: c.dst, cleanup: () => {} };
}

export async function openDb(file) {
  if (!fs.existsSync(file)) return null;
  const mod = await nodeSqlite();
  let src;
  try { src = copyToTemp(file)?.dst; } catch { return null; }
  if (!src) return null;
  if (mod?.DatabaseSync) {
    let db;
    // read-only first (no checkpoint of a big -wal on close); read-write only if a hot journal needs a rollback
    try { db = new mod.DatabaseSync(src, { readOnly: true }); db.prepare('select 1').get(); }
    catch { try { db = new mod.DatabaseSync(src); db.prepare('select 1').get(); } catch { return null; } }
    return {
      cli: false,
      all: (sql, ...p) => db.prepare(sql).all(...p),
      get: (sql, ...p) => db.prepare(sql).get(...p),
      iterate: (sql, ...p) => db.prepare(sql).iterate(...p),
      tables: () => db.prepare("select name from sqlite_master where type in ('table','view')").all().map(r => r.name),
      close: () => { try { db.close(); } catch {} },
    };
  }
  // CLI fallback (Node < 22.13). BLOB columns come back as text here: select hex(col) and decode when db.cli is true.
  const which = spawnSync('sqlite3', ['-version']);
  if (which.status !== 0) return null;
  const lit = v => v == null ? 'NULL' : typeof v === 'number' || typeof v === 'bigint' ? String(v) : `'${String(v).replace(/'/g, "''")}'`;
  const q = (sql, params) => {
    let i = 0;
    if (params.length) sql = sql.replace(/\?/g, () => lit(params[i++]));
    const r = spawnSync('sqlite3', ['-json', src, sql], { maxBuffer: 1 << 30, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(r.stderr || 'sqlite3 failed');
    return r.stdout.trim() ? JSON.parse(r.stdout) : [];
  };
  return {
    cli: true,
    all: (sql, ...p) => q(sql, p),
    get: (sql, ...p) => q(sql, p)[0],
    iterate: (sql, ...p) => q(sql, p)[Symbol.iterator](),
    tables: () => q("select name from sqlite_master where type in ('table','view')", []).map(r => r.name),
    close: () => {},
  };
}
