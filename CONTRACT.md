# Collector and launcher contract

agents-wrapped builds one Wrapped-style carousel from the local history of every AI coding agent on a computer.
Two kinds of plug-ins feed it:

- **Collectors** (`scripts/collectors/<id>.mjs`) read one agent's own logs: Claude Code, Codex, Gemini CLI, …
- **Launchers** (`scripts/launchers/<id>.mjs`) are apps that start agents: bb, T3 Code, Orca, Conductor,
  Vibe Kanban. Sessions they start usually land in the agent's own logs, so a launcher mostly *labels*
  sessions ("this Codex session came from T3 Code") instead of counting them again.

Every session is counted exactly once and carries a **via** label: `direct` or a launcher id.

Rules for everyone:

- **Read only.** Never write, lock, migrate or "touch" anything inside a tool's data directory. SQLite goes through
  `openDb()` from `scripts/lib/io.mjs` (read-only, copies the file to a temp dir if the app holds a lock).
- **No network, no npm dependencies.** Node 22+ built-ins only (`node:sqlite` through `openDb`, zstd through
  `readLines`/`zstdDecompress`).
- **Paths only from `ctx.paths`** (`scripts/lib/paths.mjs`): never `os.homedir()` or `process.env` directly, so tests
  can point a collector at a fixture home and pretend to be another OS. Cover macOS, Linux and Windows locations.
- Prompt and reply **text never leaves the aggregate**, except the first prompt of the year (160 chars), as in the
  original claude-wrapped.
- Stream big files (`readLines` / `readJsonl`), don't `readFileSync` a 2 GB log.
- `notes` are short English strings for the console and the JSON (the agent running the skill reads them);
  they are not shown on slides.

## Canonical ids

| Collector id | Product | | Launcher id | Product |
|---|---|---|---|---|
| `claude` | Claude Code | | `bb` | bb |
| `codex` | Codex | | `t3code` | T3 Code |
| `gemini` | Gemini CLI | | `orca` | Orca |
| `qwen` | Qwen Code | | `conductor` | Conductor |
| `opencode` | OpenCode | | `vibe-kanban` | Vibe Kanban |
| `kilo` | Kilo Code (CLI + VS Code) | | | |
| `cline` | Cline (VS Code + CLI) | | | |
| `roo` | Roo Code | | | |
| `crush` | Crush | | | |
| `goose` | Goose | | | |
| `kimi` | Kimi Code | | `zed` | Zed (external agents via ACP) |
| `grok` | Grok Build | | | |
| `pi` | Pi | | | |
| `droid` | Factory Droid | | | |
| `copilot` | GitHub Copilot (CLI + VS Code chat) | | | |
| `cursor` | Cursor (IDE + cursor-agent) | | | |
| `antigravity` | Antigravity (IDE + CLI) | | | |
| `kiro` | Kiro (IDE + kiro-cli) | | | |
| `zed` | Zed Agent | | | |
| `warp` | Warp | | | |
| `aider` | Aider | | | |
| `amp` | Amp | | | |
| `windsurf` | Windsurf | | | |

## ctx

Both kinds get the same `ctx` from `scripts/wrapped.mjs`:

```js
{
  year,                       // 2026
  paths,                      // makePaths(): home, env, platform, appSupport, xdgData, envDir(), vscodeUserDir(), first(), existing()
  via,                        // Via instance (see scripts/lib/via.mjs); collectors only
  homes(agentId, defaults),   // existing dirs: defaults + extra homes launchers reported for this agent (Orca per-account homes, …)
  log(...args),               // progress to stderr
}
```

## Collector module

```js
export const id = 'codex';
export const label = 'Codex';            // product name on slides
export async function collect(ctx) {
  const split = new Split(ctx);          // scripts/lib/via.mjs — one Builder per via label
  for (const file of files) {
    const s = split.session({ id, cwd, parentId, isSub, entry, project });
    s.prompt(ts, text);                  // human-typed prompt only (see below)
    s.reply(ts, modelId, text);          // one assistant message
    s.usage(ts, modelId, { input, output, cacheRead, cacheWrite, reasoning, usd });
    s.tool(ts, canonicalName, { command, file_path, file_paths, content, new_string, lines, skill, subagent_type });
    s.event(ts);                         // other timestamped activity (tool results, …) for active time
    s.interrupt(ts);                     // user pressed Esc / cancelled (ts optional; outside the year it is ignored)
    s.end();                             // always
  }
  return {
    parts: split.result(),               // { direct: {A, minuteMap, extra}, bb: {...}, t3code: {...} }
    coverage: {                          // optional but expected
      firstDay: '2026-03-02',            // first day with data this year (or null)
      partial: false,                    // true if the tool deleted older history (auto-cleanup)
      retention: { setting: 'cleanupPeriodDays in ~/.claude/settings.json', howTo: 'Set "cleanupPeriodDays": 400 to keep a full year.' } // when the tool auto-deletes
    },
    notes: ['English one-liners: what could not be read, assumptions'],
  };
}
```

Session semantics (see `scripts/lib/agg.mjs`):

- `id` — the agent's own session id (used by launchers to label it). `parentId` — parent session for subagents/forks;
  a child inherits its parent's via label. `isSub: true` for subagents: tokens and tools count, prompts/hours/sessions don't.
- **Prompts**: only text a human typed. Drop system wrappers, tool results, injected AGENTS.md/rules/context, compaction
  summaries, `<command-…>` envelopes and messages from other agents. Slash commands count (`/foo`), so do `$skill` calls.
- **Tokens, never twice**: `input` = uncached input only (OpenAI-style logs: `input_tokens - cached_input_tokens`),
  `cacheRead`, `cacheWrite` (Anthropic `cache_creation`), `output` (OpenAI `output_tokens` already includes reasoning;
  pass `reasoning` for information only). If the source writes running totals, take deltas or the last total.
  `usd` only if the tool itself logged a real cost.
- **Tools**: map names to canonical ones — `Bash` (any shell command), `Read`, `Edit` (edit/patch), `Write` (create),
  `Grep`, `Glob`, `LS`, `WebSearch`, `WebFetch`, `Agent` (spawn subagent), `Skill`, `TodoWrite`; MCP as
  `mcp__<server>__<tool>`; anything else as is.
- `entry` — how the agent was run: `cli`, `desktop`, `vscode`, `jetbrains`, `exec`, `sdk`… (via labels are added automatically).
- Timestamps are epoch ms; events outside `ctx.year` are dropped by the Builder.

Prices: don't hardcode them in the collector. Add the models the tool uses to `data/prices.json`
(or, while several people work in parallel, a fragment `data/prices.d/<id>.json` that is merged on load)
(`{ "models": [{ "id", "aliases", "name", "family", "price": [in, out, cacheRead, cacheWrite], "source", "checked" }] }`).
Claude ids are priced automatically. A model without a public price stays unpriced; don't guess.

## Launcher module

```js
export const id = 't3code';
export const label = 'T3 Code';
export async function load(ctx) {          // null if the launcher was never used on this computer
  return {
    sessions: new Map([[agentSessionId, { agent: 'codex', threadId, child: false }]]),  // child: an agent spawned it
    cwdPrefixes: ['/Users/me/.t3/worktrees'],      // a session whose cwd is inside belongs to this launcher
    agentHomes: { claude: ['/…/orca/accounts/a1/.claude'] },  // extra places where agents write logs when launched from here
    servicePrompts: [/^Your earlier AskUserQuestion/],   // "user" messages the launcher itself injects; not counted as prompts
    prefixSessionsAreChild: false,          // true: a session matched only by cwdPrefixes was started by an agent, not a human
    stats: {                                // the launcher's own numbers for its slide (all optional)
      firstDay, lastDay, threads, childThreads, projects, worktrees, messages, interThreadMessages,
      byAgent: { codex: { threads: 12 }, claude: { threads: 30 } },
    },
    notes: [],
  };
}
// Optional: conversations that exist ONLY in the launcher's store (no agent log anywhere). Runs after all collectors;
// ctx.foundSessionIds (Set) holds every agent session id the collectors found, so only the rest is added.
// May return { agents: [{ agent, agentLabel, parts }, …] } to report several agents at once.
export async function collect(ctx) { /* same return shape as a collector; use new Split(ctx) and session({ …, via: id }).
                                     Add agent: 'codex' (a collector id) so the time counts for that agent; otherwise it counts as the launcher itself. */ }
```

`agentHomes[agentId]` lists directories that play the same role as that collector's default data root — the value
its `*_HOME` / config-dir variable would take: `claude` → like `~/.claude` (`CLAUDE_CONFIG_DIR`), `codex` → like
`~/.codex` (`CODEX_HOME`), `opencode` → like `~/.local/share/opencode`, `gemini`/`antigravity` → like `~/.gemini`,
`pi` → like `~/.pi/agent`, `grok` → like `~/.grok`. Collectors call `ctx.homes(id, [defaultRoot, …])` and scan every root.

`load()` runs for all launchers before any collector, so `ctx.via` already knows every launcher's sessions.
Never return the same conversation from `collect()` that an agent collector will also find.

## Tests

Each plug-in ships a tiny synthetic fixture (never real user data):

```
test/fixtures/<id>/home/…          # files laid out exactly as on disk, relative to the home dir (macOS layout)
test/fixtures/<id>/expected.json   # what the collector must return for that home
test/fixtures/<id>/make.mjs        # optional: script that (re)creates binary fixtures such as SQLite files
```

`expected.json`:

```json
{ "year": 2026, "kind": "collector",
  "parts": { "direct": { "sessions": 2, "prompts": 3, "assistantTurns": 4,
                         "tokens": { "input": 100, "output": 50, "cacheRead": 0, "cacheWrite": 0 },
                         "tools": { "Bash": 1 }, "models": ["gpt-6.2-sol"] } } }
```

For a launcher fixture use `"kind": "launcher"` and `"load": { "sessions": 3, "cwdPrefixes": 1, "stats": { "threads": 3 } }`.
A launcher fixture may also contain agent logs and `"collectors": { "codex": { "parts": { "t3code": {…} } } }` to check
labelling end to end.

Run: `node --test "test/*.test.mjs"` (all; a bare `node --test` would also run the fixture generators `make.mjs`) or `node scripts/run-one.mjs <id> --home test/fixtures/<id>/home --year 2026`.
