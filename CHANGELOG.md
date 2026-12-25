# Changelog

## 1.2.1

- Slide titles give the good news of the year, and a slide has one short footnote at most. Unpriced tokens and since when the logs are kept are no longer on the slides: they are in the JSON, and the agent that builds the page tells you. The share of prompts with no recognized genre is in the JSON too (`useCases`, `other`).
- The months slide counts prompts instead of hours: Claude Code keeps the prompt history after it deletes the logs, so the slide names your biggest month also then. No more faded months. In the JSON, `lineup[].monthly` is now prompts.

## 1.2.0

The numbers were checked against real histories and several were wrong. They are counted anew, by five rules in the README ("How it counts").

- Value and tokens: every request is priced once, at its own rates (hour-long cache writes, long prompts), Opus 5.6 and Sonnet 5.6 included. A day whose Claude Code logs are gone is taken from Claude Code's statistics instead of being added to what is left of the logs; where that is an estimate, the page shows a range.
- Prompts, hours, days and sessions count only what you started. Sessions started by scripts or other agents add tokens and tools only; `/clear`, `/model` and other commands of the app are not prompts.
- Hours are called hours of agent work, and parallel work counts once, projects included. The biggest day shows the longest run without a break instead of the longest session.
- "Top N %" uses only the days that have logs and says from which date.
- Slides counted from the logs say since when each agent's logs are kept; months with missing logs are faded.
- Kinds of work are recognized from word lists, Russian included, so far fewer prompts are left out; the rest is a line "Not recognized" instead of the biggest circle.
- "You pushed back" counts complaints only, and its tile names the words. The "wow" tile does the same.
- The JSON next to the page is version 3: tokens and value are `{ low, high }`, `longestRun` replaces `longestSession`.

## 1.1.1

- "Top N %" no longer overstates your place. The curve had too few heavy users: Anthropic publishes only an average and a 90th percentile, and those two fit a wide range of spreads. The spread now comes from Jellyfish, Cursor and Viberank data. For example, $200 per active day is now top 0.5 %, not top 0.1 %.
- Nothing finer than 0.1 % is shown: the data can't tell.
- The slide names its sources, and the README explains the method, the numbers behind it and their limits.

## 1.1.0

- A real soundtrack instead of generated notes: "Stylish Funk Smooth Party" by MiroMaxMusic (Pixabay Content License, see README).
- The song follows the story. The intro opens it, the quiz waits in a quiet part, an answer starts the build, and on the slides with a big number (hours, the first launcher, the top model, the value, the personality) the chorus lands with the number.
- Slides turn on a bar of the song.
- The page is now about 1.6 MB instead of 0.1 MB; the music stands at its end, so the first slide shows before it has loaded.

## 1.0.3

- Sounds no longer pile up. Chords follow each other without a jump, an accent starts on the beat, and while it sounds the melody, bass and drums wait; the next slide or accent cuts the previous one off, reverb included.
- Accents and the quiz sounds use notes that fit every chord of the loop. The click on every swipe is gone.
- After the page was busy for a moment, the missed notes are skipped instead of sounding all at once.
- The pause button, a held finger and a hidden tab each keep the music stopped until the last of them ends. Time in a hidden tab no longer counts, so the story does not jump ahead when you come back.

## 1.0.2

- One fact per slide. The small captions above titles, side remarks under numbers, the running title and the four teaser slides are gone; the story is shorter (29 slides instead of 33 on the sample data).
- Every text is rewritten: plain statements instead of jokes and praise, no gendered forms in Russian. Under the personality type stands what decided it, not a compliment.
- Larger type and simpler charts: name and value in one line with the bar under them, number tiles that fill the slide, no text smaller than 12 px on a phone.
- The share card has fewer captions, larger numbers and no four-letter code.
- Lines no longer break before a dash or after a number; decorations are mirrored in right-to-left languages.
- Keyboard focus is visible on every slide, buttons are at least 44 px to touch, text has a contrast of 4.5:1, and with "reduce motion" on nothing counts up or types itself.
- The story fits short screens and a phone held sideways.
- The model slide says whether its shares count replies or tokens. The month chart shows clock hours: agents working side by side count once, as in the total.
- Right-to-left layout for every language written in a right-to-left script (Pashto, Sorani Kurdish, Uyghur and others), not just four of them.
- A translation made for an older version: strings that no longer fit, and the neutral ones for the share card, are shown in English, and the build says so. Run `--check-locale <code>` and translate what it lists.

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
