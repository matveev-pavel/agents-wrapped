# Collector and launcher contract

agents-wrapped builds one Wrapped-style carousel from the local history of every AI coding agent on a computer.
Two kinds of plug-ins feed it:

- **Collectors** (`scripts/collectors/<id>.mjs`) read one agent's own logs: Claude Code, Codex, Gemini CLI, …
- **Launchers** (`scripts/launchers/<id>.mjs`) are apps that start agents: bb, T3 Code, Orca, Conductor,
  Vibe Kanban. Sessions they start usually land in the agent's own logs, so a launcher mostly *labels*
  sessions ("this Codex session came from T3 Code") instead of counting them again.

Every session is counted exactly once and carries a **via** label: `direct` or a launcher id.

## Rules of the calculation

1. **A request is priced once, when it is read.** `usage()` puts it into the journal `A.usage[day][model] =
   { msgs, input, output, cacheRead, cacheWrite, usd, unpriced }` with its price (`requestCost()`, or the cost the tool
   itself logged). Every total of tokens and dollars (models, months, the year, $ per day) is a sum over the journal.
2. **A day has one source.** Claude Code's day is complete when the transcripts hold at least the tool calls that
   `stats-cache.json` has for it (and no session of `history.jsonl` of that day lacks a transcript). An incomplete day
   takes its tokens from `stats-cache.json` alone, as `A.recorded[day][model] = { tokens: [low, high], usd: [low, high] }`;
   whatever that profile's journal and the launchers hold for that day is dropped. This is decided per profile (config
   root; roots that hold copies of the same sessions or statistics are one profile), then the profiles add up. Claude Code before 2.1.354 (2026-12-21) wrote totals
   two to three times too high, so earlier days are `recorded / 3 … recorded / 2`
   ([changelog](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md)).
3. **What a person started counts.** A session started by a script or an agent gives tokens and tools, not prompts,
   hours, days or sessions.
4. **Time is stretches.** A session keeps the stretches it was active (a pause counts as at most 10 minutes); hours of
   any slice (year, agent, project) are their union.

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
    const s = split.session({ id, cwd, parentId, isSub, entry, project }); // entry: see the list below
    s.prompt(ts, text);                  // human-typed prompt only (see below)
    s.reply(ts, modelId, text);          // one assistant message
    s.usage(ts, modelId, { input, output, cacheRead, cacheWrite, cacheWrite1h, reasoning, usd, oneRequest });
    s.tool(ts, canonicalName, { command, file_path, file_paths, content, new_string, lines, skill, subagent_type });
    s.event(ts);                         // other timestamped activity (tool results, …) for active time
    s.interrupt(ts);                     // user pressed Esc / cancelled (ts optional; outside the year it is ignored)
    s.end();                             // always
  }
  return {
    parts: split.result(),               // { direct: {A, minuteMap, extra}, bb: {...}, t3code: {...} }
    coverage: {                          // optional but expected
      firstDay: '2026-03-02',            // first day with data this year (or null)
      logsFrom: null,                    // first day from which the logs are complete: set it when the tool deleted
                                         // older history, null when they cover the whole year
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
  summaries, `<command-…>` envelopes and messages from other agents. Slash commands count (`/foo`), so do `$skill` calls;
  commands that manage the app (`/clear`, `/exit`, `/model`, `/mcp`, …) and shell lines (`!cmd`) do not: `prompt()`
  drops them for every agent (`scripts/lib/common.mjs`), and strips paste marks (`[Pasted text …]`, `[Image …]`).
  A voice conversation logged in pieces is one request, until the next ordinary turn.
- **Tokens, never twice**: `input` = uncached input only (OpenAI-style logs: `input_tokens - cached_input_tokens`),
  `cacheRead`, `cacheWrite` (Anthropic `cache_creation`), `output` (OpenAI `output_tokens` already includes reasoning;
  pass `reasoning` for information only). If the source writes running totals, take deltas or the last total.
  `usd` only if the tool itself logged a real cost. `cacheWrite1h` is the part of `cacheWrite` kept for an hour.
  `oneRequest: true` when the record is one request to the model (not a turn's or a session's total): only then the
  long-prompt rate can apply.
- **Tools**: map names to canonical ones — `Bash` (any shell command), `Read`, `Edit` (edit/patch), `Write` (create),
  `Grep`, `Glob`, `LS`, `WebSearch`, `WebFetch`, `Agent` (spawn subagent), `Skill`, `TodoWrite`; MCP as
  `mcp__<server>__<tool>`; anything else as is.
- `entry` — how the agent was run, a closed list; name it honestly from the logs, never from the folder:

  | entry | meaning |
  |---|---|
  | `cli` | a person in the terminal (also when the logs do not say) |
  | `desktop` | a person in the agent's desktop app, Cowork or the web |
  | `vscode`, `jetbrains`, `ide` | a person in an editor |
  | `serve`, `acp`, `gateway` | a person in a client that drives the agent (server mode, Agent Client Protocol, chat gateway) |
  | `claude.ai` | the claude.ai chat export |
  | `subagent` | a sub-session of another session (`isSub`) |
  | `exec` | a headless run (`codex exec`, `grok -p`) |
  | `sdk` | driven by a program or another agent (Agent/Codex SDK, `claude -p`, MCP server, Codex called from Claude Code) |
  | `automation`, `scheduled` | a run the app itself started on a schedule |
  | a launcher id | started in that launcher, the agent's logs do not say more |

  A `direct` session with `exec`, `sdk`, `automation` or `scheduled` is a script's run and behaves like a sub-session
  (one rule, in `scripts/lib/via.mjs`).
- Timestamps are epoch ms; events outside `ctx.year` are dropped by the Builder.

Prices: don't hardcode them in the collector. Add the models the tool uses to `data/prices.json`
(or, while several people work in parallel, a fragment `data/prices.d/<id>.json` that is merged on load):
`{ "models": [{ "id", "aliases", "name", "family", "price": [in, out, cacheRead, cacheWrite], "write1h", "long": { "over",
"price", "write1h" }, "source", "checked" }] }`. `write1h` is an hour-long cache write, `long` the rates of a request whose
prompt is longer than `over` (the whole request is billed by them). Claude ids in other spellings
(`claude-3-5-sonnet-…`, effort suffixes) find their row by family and version. A model without a public price stays
unpriced; don't guess.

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

bb only: any ACP chat can be a bb provider, so `launchers/bb.mjs` returns a provider without a collector of its own only
if it ever ran a tool (a plain chat is not an agent). Other launchers return every conversation they hold.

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
