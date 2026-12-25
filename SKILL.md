---
name: agents-wrapped
description: "Use when someone asks for their \"wrapped\", \"agents wrapped\", \"AI wrapped\", \"my year with AI agents / Claude / Codex / Cursor\", \"итоги года с ИИ\", \"мой год с агентами\", or a Spotify Wrapped style recap of how they used AI coding agents. Reads the local history of every AI coding agent on this computer (Claude Code, Codex, Gemini CLI, Qwen Code, OpenCode, Cursor, GitHub Copilot, Cline, Roo Code, Kilo Code, Goose, Crush, Kimi Code, Grok Build, Pi, Factory Droid, Antigravity, Kiro, Zed, Warp, Aider, Amp) and of launchers that run them (bb, T3 Code, Orca, Conductor, Vibe Kanban), then builds one Wrapped-style story page with music, a quiz, a personality and a shareable 1080x1920 card, in any language. Nothing is uploaded."
argument-hint: "[--year 2026] [--lang ru] [--name Alex] [--private] [--per-agent] [--chat <claude.ai export zip>]"
---

# Agents Wrapped

One command turns a person's history with AI coding agents into a Spotify Wrapped style story: full-screen slides with a soundtrack, then a share card. It reads every agent it finds on this computer and counts each session once, even when a launcher (bb, T3 Code, Orca, Conductor, Vibe Kanban) started it. Read-only, no network, no API key.

`<skill>` below is the folder this file is in.

## Run it

1. **Node.** `node --version` must be 18 or newer (22.13+ is best: it reads SQLite-based tools without the `sqlite3` command). If Node is missing, tell them to install the LTS from nodejs.org and stop.

2. **Language.** Build the page in the language the person is writing to you in, unless they asked for another one. Take its code (`en`, `ru`, `de`, `pt-BR`, `ja`, …).
   - `en` and `ru` are built in. Translations made earlier are in `~/agents-wrapped/locales/<code>.json`: run `--check-locale <code>` on one before using it. The wording of the page changes between versions; translate what it reports as missing, delete extra keys.
   - Otherwise translate it yourself before building:
     1. Read `<skill>/locales/en.json`.
     2. Write `~/agents-wrapped/locales/<code>.json` with **every** key translated. Keep `{placeholders}` exactly. A value that is an object of plural forms must have the categories this language uses (`node -e "console.log(new Intl.PluralRules('<code>').resolvedOptions().pluralCategories)"`). Keep product names (Claude Code, Codex, …) as they are. Short and plain: say what the number is and stop. No jokes, praise or explanations that `en.json` doesn't have, and no gendered forms for the reader. A title gives the year's good news; what is missing or estimated goes in one small line at the bottom.
     3. Run `node "<skill>/scripts/wrapped.mjs" --check-locale <code>` and fix everything it reports until it prints OK.
   - Never edit files inside `<skill>` itself: updates overwrite them.

3. **Build.** Pass what they asked for (`--year`, `--name`, `--private`, `--per-agent`, `--chat`). Stderr shows progress, stdout's last line is the page path, and the page opens in the browser.

   ```bash
   node "<skill>/scripts/wrapped.mjs" --lang <code>
   ```

   - Big histories take a minute or two. Run it in the background if you can and say it's scanning.
   - Default year: the current one, but in January the previous one. `--year 2025` for another.
   - `--private` hides the first prompt of the year, project names and chat titles on the page too. Offer it when they say they want to show the page on a screen or a stream. The share card never shows those anyway.
   - `--per-agent` also writes a page per agent and an `index.html`.
   - `--chat <zip>` adds a claude.ai export (Settings → Privacy → Export data on claude.ai or Claude Desktop; the emailed link expires in 24 h). If they mention one but give no path, look for the newest `data-*.zip` in Downloads, say which file, and confirm before using it: it holds private chats.
   - `--list` shows which agents and launchers have data here, without building a page.
   - Exit code 2 with "No AI agent history" means nothing was found for that year: say so, and suggest `--year` with the previous year.

4. **Tell them about it** in their language, in two or three plain sentences, without spoiling reveals. Read `wrapped-<year>.json` next to the page: hours of agent work (`totals.activeHours`), how many agents (`lineup`), the top agent, and that a personality is waiting at the end. Tokens and value are `{ low, high }`: if you name one and the ends differ, name the range. Give the page path and tell them to turn the sound on and tap through.

5. **Gaps, one line each, only if present in the JSON** (the slides don't mention them):
   - `coverage.agents[]` with `logsFrom`: that agent's logs before this date are gone. If it has `retention.howTo`, repeat it so next year is complete. Don't change their settings unless they ask.
   - `value.usd.low` below `high`: part of the year is estimated from Claude Code's own statistics, so the value is a range.
   - `unpriced.tokens > 0`: some models have no public API price, so the dollar value leaves those tokens out.
   - `value.topFrom` together with `value.topPct`: "Top N %" counts only the days from this date, the ones with complete logs.
   - `useCases` where `other` has a `share` of 0.25 or more: that share of prompts has no recognized genre, and the slides leave it out.
   - If you created a new translation, add one line: it can be shared with everyone by opening a pull request with that file to github.com/matveev-pavel/agents-wrapped.

## What's in the story

One fact per slide: cover, first prompt of the year, active days as twelve calendars with the longest streak, a guess-the-hours quiz, hours of agent work, the agents by hours, the year month by month, where the work happened (directly or through each launcher), a slide per launcher and per big agent, prompts and words, top model, projects, skills, tools, kinds of work, languages, the clock, the biggest day, small counts (please, thanks, "you're absolutely right", interrupted replies), the year's value at API prices, the personality (12 types) and the share card. Slides without data are skipped.

Controls: tap right/left, hold to pause; arrows, space, `p`, `m` on desktop. `?mute=1` starts muted, `?demo=1` shows sample data.

## Privacy

- Reads only local files of the agents above (see `CONTRACT.md` for the exact places), never writes to them, never uses the network. The page loads its fonts from Google Fonts when opened.
- The page shows the first prompt of the year, project folder names and the longest chat's title (`--private` hides them). The share card never does, so it's safe to post.

## Files

- `scripts/wrapped.mjs` — entry point: options, runs launchers then collectors, merges, writes JSON + HTML.
- `scripts/collectors/*.mjs` — one reader per agent; `scripts/launchers/*.mjs` — one per launcher. Contract and tests: `CONTRACT.md`.
- `scripts/lib/` — aggregation (`agg`, `build`, `via`), paths per OS, read-only IO and SQLite, prices, i18n, rendering.
- `assets/template.html` — the story player and share card; data, translation and music are inlined, so the page is one file (about 1.6 MB).
- `assets/soundtrack.json` — the song, where its parts are, and its license (not MIT).
- `locales/*.json` — UI strings. `data/prices.json` — API list prices with the date they were checked.
