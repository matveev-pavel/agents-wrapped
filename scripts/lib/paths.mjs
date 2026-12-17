// Where tools keep their data on each OS. Collectors and launchers never call os.homedir() or read
// process.env directly: they get a `paths` object from ctx, so tests can point everything at a fixture home
// and pretend to be another platform.
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

export function makePaths({ home = os.homedir(), env = process.env, platform = process.platform } = {}) {
  const j = (...p) => path.join(home, ...p);
  const isMac = platform === 'darwin', isWin = platform === 'win32';
  const xdgData = env.XDG_DATA_HOME || j('.local', 'share');
  const xdgConfig = env.XDG_CONFIG_HOME || j('.config');
  const xdgState = env.XDG_STATE_HOME || j('.local', 'state');
  const xdgCache = env.XDG_CACHE_HOME || j('.cache');
  const appData = env.APPDATA || j('AppData', 'Roaming');        // Windows roaming
  const localAppData = env.LOCALAPPDATA || j('AppData', 'Local'); // Windows local
  // Electron / desktop "user data" root: macOS Application Support, Windows %APPDATA%, Linux ~/.config
  const appSupport = isMac ? j('Library', 'Application Support') : isWin ? appData : xdgConfig;

  const P = {
    home, env, platform, isMac, isWin, isLinux: !isMac && !isWin,
    join: j,
    xdgData, xdgConfig, xdgState, xdgCache, appData, localAppData, appSupport,
    // `${HOME_VAR}` override or default under home, e.g. P.envDir('CODEX_HOME', '.codex')
    envDir(varName, ...fallback) { return env[varName] ? path.resolve(env[varName]) : j(...fallback); },
    // VS Code-family editors: product folder names → their User/ dir on this OS
    vscodeUserDir(product = 'Code') { return path.join(appSupport, product, 'User'); },
    vscodeProducts: ['Code', 'Code - Insiders', 'VSCodium', 'Cursor', 'Windsurf', 'Kiro', 'Trae', 'Antigravity', 'Positron'],
    exists(p) { try { fs.accessSync(p); return true; } catch { return false; } },
    // First existing path from candidates (or null)
    first(...cands) { for (const c of cands.flat()) if (c && P.exists(c)) return c; return null; },
    // All existing paths, de-duplicated by realpath
    existing(...cands) {
      const seen = new Set(), out = [];
      for (const c of cands.flat()) {
        if (!c || !P.exists(c)) continue;
        let r = c; try { r = fs.realpathSync(c); } catch {}
        if (!seen.has(r)) { seen.add(r); out.push(c); }
      }
      return out;
    },
  };
  return P;
}
