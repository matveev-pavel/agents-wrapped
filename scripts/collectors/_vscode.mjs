// Shared by collectors of VS Code extensions (cline, roo, kilo, copilot): every `User/` data dir of the VS Code
// family on this computer. Not a collector itself (files starting with `_` are skipped by the loader).
import fs from 'node:fs';
import path from 'node:path';

// → [{ product, user }] for existing `User` dirs: desktop products (Code, Insiders, VSCodium, Cursor, Windsurf, …),
// portable / VSCODE_APPDATA overrides and remote servers (~/.vscode-server/data/User and its forks).
export function vscodeUserDirs(P) {
  const out = [], seen = new Set();
  const add = (product, user) => {
    if (!user || !P.exists(user)) return;
    let key = user; try { key = fs.realpathSync(user); } catch {}
    if (seen.has(key)) return;
    seen.add(key); out.push({ product, user });
  };
  if (P.env.VSCODE_PORTABLE) add('portable', path.join(P.env.VSCODE_PORTABLE, 'user-data', 'User'));
  for (const product of P.vscodeProducts) {
    if (P.env.VSCODE_APPDATA) add(product, path.join(P.env.VSCODE_APPDATA, product, 'User'));
    add(product, P.vscodeUserDir(product));
  }
  // Linux packages of VSCodium / OSS builds use their own folder names.
  for (const product of ['Code - OSS', 'code-oss', 'VSCodium - Insiders']) add(product, P.vscodeUserDir(product));
  for (const server of ['.vscode-server', '.vscode-server-insiders', '.vscodium-server', '.cursor-server', '.windsurf-server', '.vscode-remote']) {
    add(server, P.join(server, 'data', 'User'));
  }
  return out;
}

// globalStorage/<extensionId> folders for any of the ids (matched case-insensitively: VS Code lowercases them).
export function extensionStorages(P, ids) {
  const want = new Set(ids.map(s => s.toLowerCase()));
  const out = [];
  for (const { product, user } of vscodeUserDirs(P)) {
    const gs = path.join(user, 'globalStorage');
    let names = []; try { names = fs.readdirSync(gs); } catch { continue; }
    for (const n of names) if (want.has(n.toLowerCase())) out.push({ product, user, dir: path.join(gs, n), ext: n });
  }
  return out;
}

// `"key": "value"` from a VS Code settings.json (JSONC: comments and trailing commas allowed). Strings only.
export function vscodeSetting(user, key) {
  let text; try { text = fs.readFileSync(path.join(user, 'settings.json'), 'utf8'); } catch { return null; }
  const m = text.match(new RegExp(`"${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`));
  if (!m) return null;
  try { return JSON.parse(`"${m[1]}"`); } catch { return m[1]; }
}

// file:///home/me/app, file:///c%3A/Users/me/app, vscode-remote://ssh-remote%2Bhost/home/me/app → a plain path.
export function uriToPath(uri) {
  if (!uri || typeof uri !== 'string') return null;
  const m = uri.match(/^[a-z][\w+.-]*:\/\/[^/]*(\/.*)$/i);
  if (!m) return null;
  let p; try { p = decodeURIComponent(m[1]); } catch { p = m[1]; }
  if (/^\/[a-z]:\//i.test(p)) p = p.slice(1).replace(/\//g, '\\');
  return p;
}
