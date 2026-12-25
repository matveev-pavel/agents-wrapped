# Agents Wrapped

Your year with AI coding agents, told like Spotify Wrapped. One skill reads the history every agent already keeps on your computer — Claude Code, Codex, Gemini CLI, Cursor, Copilot, OpenCode and 15+ more — and turns it into one story: hours, agents, where the work happened, top models, skills and tools, the biggest day and a personality type, with music and a share card at the end. In any language.

**Page and demo:** [demo on sample data](https://matveev.ai/wrapped/demo/en/) · [matveev.ai/wrapped](https://matveev.ai/wrapped) (the page is in Russian)

## Install

```bash
npx skills add matveev-pavel/agents-wrapped
```

Works with Claude Code, Codex, Cursor, OpenCode, Gemini CLI and other agents that support skills ([skills.sh](https://skills.sh)). Or clone it into your agent's skills folder:

```bash
git clone https://github.com/matveev-pavel/agents-wrapped ~/.claude/skills/agents-wrapped
```

Or download [agents-wrapped.zip](https://github.com/matveev-pavel/agents-wrapped/releases/latest/download/agents-wrapped.zip) and unpack it there.

The `npx skills` installer needs Node 22.20 or newer; `git clone` and the ZIP work with any Node. The skill itself runs on Node 18+ (22.13+ recommended: it then reads SQLite-based tools without the `sqlite3` command).

## Run

Ask your agent:

```
make my agents wrapped
```

or type `/agents-wrapped` where slash commands work. It builds the page in the language you're talking in; ask for any other language and the agent translates the page for you. Without an agent:

```bash
node ~/.claude/skills/agents-wrapped/scripts/wrapped.mjs --lang en
```

Options: `--year 2025`, `--name Alex`, `--lang de`, `--only claude,codex`, `--per-agent` (a page per agent plus an index), `--private` (hide your first prompt, project names and chat titles on the page), `--no-credit`, `--chat <claude.ai export zip>`, `--out <dir>`, `--no-open`, `--list` (what was found).

The page is saved to `~/agents-wrapped/<year>/wrapped-<year>.html`: one file you can open any time.

## What it reads

| Agents | Launchers (apps that start agents) |
|---|---|
| Claude Code (CLI, Desktop, Agent SDK), Codex (CLI, app, IDE), Gemini CLI, Qwen Code, OpenCode, Kilo Code, Cline, Roo Code, Crush, Goose, Kimi Code, Grok Build, Pi, Factory Droid, GitHub Copilot (CLI, VS Code), Cursor (IDE, CLI), Antigravity, Kiro, Zed, Warp, Aider, Amp, Windsurf | bb, T3 Code, Orca, Conductor, Vibe Kanban, Zed (external agents) |

A session started by a launcher is counted once, under its agent, and labelled with the launcher, so the story can show where you worked. Exact locations and how each format is read: [CONTRACT.md](CONTRACT.md) and `scripts/collectors/`.

Some tools keep little or nothing locally: Windsurf encrypts its history, recent Amp threads live in the cloud, Cursor and Kiro log almost no token counts, Warp keeps only the last 200 conversations. The build prints what it couldn't count for each agent.

### How each one was checked

| Checked on real history | Checked on synthetic fixtures (format from the tool's source) | No readable local history |
|---|---|---|
| Claude Code, Codex, OpenCode, Antigravity, Grok Build, Kimi Code, Pi, Goose, Crush, Qwen Code, Aider, Kilo Code (CLI), Cline, Kiro (CLI); launchers bb, T3 Code, Orca, Vibe Kanban, Zed | Gemini CLI, Cursor, GitHub Copilot, Roo Code, Factory Droid, Warp, Amp, Zed Agent, Kilo Code (VS Code), Kiro (IDE); launcher Conductor | Windsurf (encrypted) |

Every collector and launcher also has a fixture test that runs on macOS, Linux and Windows in CI.


## Languages

English and Russian are built in. For any other language the agent running the skill translates `locales/en.json` into `~/agents-wrapped/locales/<code>.json`, checks it with `node scripts/wrapped.mjs --check-locale <code>`, and builds the page. A pull request with that file makes the language built in for everyone.

## Music

The soundtrack is "[Stylish Funk Smooth Party](https://pixabay.com/music/funk-stylish-funk-smooth-party-no-copyright-620664/)" by MiroMaxMusic, under the [Pixabay Content License](https://pixabay.com/service/license-summary/): free to use as a part of this page, no credit needed. It is cut and arranged to follow the slides (`assets/soundtrack.json`) and is **not** covered by the MIT license: don't take it out and pass it on as a track. To use another song, replace that file.

## Privacy

Everything runs on your computer. The scripts read agent history files and never write to them, never use the network, and never upload anything. The page loads its fonts from Google Fonts when you open it.

The page shows your first prompt of the year, project folder names and your longest chat's title (`--private` hides them). The share card leaves all of those out, so it's safe to post.

## How it counts

Five rules. The slides are sums over what they give.

1. **A model request is priced once, when it is read.** Its tokens go into a journal by day and model with their price: the cost the tool logged, else the public API list price ([data/prices.json](data/prices.json), with the date it was checked). Cache writes kept for an hour have their own rate there, and so do very long prompts, where the logs record single requests. The value, the models, the tokens of a month and the cost per day are sums over the journal (with the days of rule 2 that come from Claude Code's statistics). It isn't what a subscription cost you; models without a public price are left out, and `unpriced` in the JSON says how many tokens that is.
2. **A day has one source.** A Claude Code day is complete when its logs have something in them, at least as many tool calls as `stats-cache.json` records for it, and a log for every session in which `history.jsonl` has a prompt of that day. A complete day comes from the logs; an incomplete day that the statistics know comes from `stats-cache.json` as a whole, whatever the logs or a launcher still hold of it. The two are never added up. With several Claude Code config folders each is checked on its own and then they add up (copies of one folder count once). The day after the last incomplete one is the date the logs go back to.
3. **Only what a person started counts as theirs.** A subagent, or a session started by a script or another agent, adds tokens and tool calls, but no prompts, hours, days or sessions. A script's run is one made outside any launcher by `codex exec`, `claude -p`, an SDK, another agent, a schedule or an automation, as far as the agent's logs say so; in bb, also a thread a workflow or an automation started. Commands of the app itself (`/clear`, `/model`, …) and `!shell` lines are not prompts. A day taken from `stats-cache.json` counts as active.
4. **Time is stretches.** In a session the time between events counts, and a pause longer than 10 minutes counts as 10. The hours of anything (the year, an agent, a project) are the union of its stretches: parallel work counts once. So the agents together can add up to more than the total.
5. **A title gives the good news of the year**; a slide has at most one short footnote, and the rest about estimates and gaps is in this README and in the JSON.

Limits:

- Claude Code before 2.1.354 saved token totals two to three times too high, and newer versions correct them only for days whose transcripts are still on disk ([Claude Code changelog](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md)). So for a day taken from the statistics before that release the page counts from a third to a half of what was saved, and shows the tokens and the value as a range.
- The statistics have no prompts and no hours: those come only from what is left of the logs and the prompt history.
- Some agents (Kimi Code among them) do not record that a run was headless: such runs count as yours.
- Genres come from word lists in English and Russian. A session whose first prompts have none of the words is `other` in the JSON (`useCases`); the slide shows only the genres it knows.

## Top N %

The "Top N %" slide is an estimate, and only for Claude Code. It takes your Claude Code cost per active day at API list prices, over the days since the logs are complete (earlier days are left out; `value.topFrom` in the JSON is the date it counted from), and places it on a log-normal curve with a 90th percentile of $30 and σ = 1.3:

```
z = 1.2816 + ln(cost per active day / 30) / 1.3
share of users above you = 1 − Φ(z)
```

An active day here is any day with spend, as in Anthropic's figure. The share is rounded up to one of 0.1, 0.5, 1, 2, 3, 5, 10, 15, 20, 25, 30, 40 or 50 %. Anything finer than 0.1 % is shown as 0.1 %; above 50 % there is no slide.

| Source | What it gives | Used for |
|---|---|---|
| Anthropic, [Claude Code costs](https://code.claude.com/docs/en/costs) | Enterprise deployments: about $13 per developer per active day on average, below $30 for 90 % of users | The level: P90 = $30 |
| Jellyfish, [State of AI in Software Engineering, H1 2026](https://jellyfish.co/state-of-ai-software-engineering/) | May 2026. Weekly Claude Code tokens per user: P50 23M, P90 173M (σ 1.57). Monthly spend per user, where the report doesn't say which tools it covers: mean $248 = 3.5 × median, P99 $2,452 = 35 × median (σ 1.53–1.58) | The spread |
| Cursor, [The asymmetry of token consumption](https://cursor.com/insights/the-asymmetry-of-token-consumption), 1 September 2026 | Over four weeks the top 1 % used 22.8 % of tokens, the top 10 % used 63.6 % (σ 1.58–1.63) | The spread |
| [Viberank](https://www.viberank.app/data), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), retrieved 2026-12-24 | 1,451 developers, spend per month: P50 $1,667, P90 $10,747, P99 $48,636 (σ 1.45) | The spread only, not the level |

The two Anthropic figures don't fix σ: with P90 = $30, any σ from 1.0 to 1.6 gives a mean of $13–14. So σ comes from the other three, which measure weeks or months. The slide needs the spread between people in their average cost per active day, which is smaller, because heavy users are also active on more days. In 468 user-weeks on Viberank with Claude Code only, σ was 2.00 for the cost of a week and 1.68 for that week's average per active day, a ratio of 0.84. Applied to the other sources as an approximation: 1.55 × 0.84 ≈ 1.3.

Limits:

- There are no official figures for P95 to P99.9: the far end of the curve is extrapolated.
- The Anthropic and Jellyfish data are about companies, not personal accounts.
- Viberank users chose to publish their numbers, so only the shape of their distribution is used.
- The result is an estimate with a range. For $183 per active day, σ from 1.1 to 1.6 moves the share from 0.17 % to 0.79 %; σ = 1.3 gives 0.38 %.

## Add an agent

Each agent is one file in `scripts/collectors/`, each launcher one file in `scripts/launchers/`, plus a tiny synthetic fixture under `test/fixtures/`. See [CONTRACT.md](CONTRACT.md); `node --test "test/*.test.mjs"` runs everything.

## Credits

Based on [claude-wrapped](https://github.com/nateherkai/claude-wrapped) by Nate Herk (MIT): the story and the share card started there. Where many tools keep their data was cross-checked against [tokscale](https://github.com/junhoyeo/tokscale) (MIT). Not affiliated with Anthropic, OpenAI, Google, Spotify or any tool listed here.

## License

MIT, see [LICENSE](LICENSE). The music has a license of its own, see [Music](#music).
