# Changelog

## 1.0.1

- The share card no longer addresses the person who posts it: "2026 with AI agents", "My type", "Hours with agents". A translation made before this release keeps its own wording until the new `card.*All` keys are added.
- Skills are shown without the plugin name (`/cross-review`, not `/plugin:cross-review`), and the long "top users" caption on the card shrinks to fit.
- Tab and Enter reach only the shown slide, not the invisible buttons and links of the others.
- Decorations no longer cross text, buttons or tiles (cover, first prompt, biggest day, top model, skills and others).
- The sample data behind the demo and `?demo=1` adds up: calendar, streak, rhythm, prompts and hours agree.
- For sites that show the page as a demo: an optional call-to-action button on the last slide (`cta: { url, label }` in the data; a link to another domain opens in a new tab) and a `wrapped:slide` window event for analytics. The page itself sends nothing.

## 1.0.0

First public release.

- One Wrapped carousel for every AI coding agent on the computer: Claude Code, Codex, Gemini CLI, Qwen Code, OpenCode, Kilo Code, Cline, Roo Code, Crush, Goose, Kimi Code, Grok Build, Pi, Factory Droid, GitHub Copilot, Cursor, Antigravity, Kiro, Zed, Warp, Aider, Amp (Windsurf is detected; its history is encrypted).
- Launchers label the sessions they start, so each session is counted once and the story shows where you worked: bb, T3 Code, Orca, Conductor, Vibe Kanban, Zed.
- Any language: English and Russian built in, other languages translated by the agent running the skill and checked with `--check-locale`.
- `--private`, `--per-agent`, `--chat` (claude.ai export), API-price value with a dated price table.
- Based on claude-wrapped by Nate Herk (MIT).
