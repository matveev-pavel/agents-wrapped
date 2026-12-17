// Recreates the synthetic Aider home: node test/fixtures/aider/make.mjs
// Aider writes into project folders: <project>/.aider.chat.history.md and <project>/.aider.input.history.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.env.NODE_TEST_CONTEXT) process.exit(0);

const home = path.join(path.dirname(fileURLToPath(import.meta.url)), 'home');
fs.rmSync(home, { recursive: true, force: true });
const w = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };

// ~/Projects/proj-a: two runs in 2026 (Claude with cache, then GPT), a banner-only run, edits, commits, /commands, ^C,
// and a "####" heading inside a model answer that must not become a prompt.
w(path.join(home, 'Projects', 'proj-a', '.aider.chat.history.md'), `
# aider chat started at 2026-12-01 09:00:00

> Aider v0.86.1
> Main model: claude-sonnet-5-5 with diff edit format, prompt cache, infinite output
> Weak model: claude-haiku-5-5
> Git repo: .git with 42 files
> Repo-map: using 4096 tokens, auto refresh

#### /add src/app.py

> Added src/app.py to the chat

#### Fix the off-by-one error in paginate()

I found the bug: the loop runs one extra iteration.

src/app.py
\`\`\`python
<<<<<<< SEARCH
    for i in range(n + 1):
=======
    for i in range(n):
>>>>>>> REPLACE
\`\`\`

> Tokens: 8.2k sent, 1.1k cache write, 3.4k cache hit, 350 received.
Cost: $0.03 message, $0.03 session.
> Applied edit to src/app.py
> Commit a1b2c3d fix: off-by-one in paginate()
> You can use /undo to undo and discard each aider commit.

#### Now add a test
#### for the empty list case

Here is the test.

> Tokens: 12k sent, 420 received. Cost: $0.04 message, $0.07 session.
> Applied edit to tests/test_app.py
> Commit d4e5f6a test: empty list

#### /run pytest -q

> Add 0.3k tokens of command output to the chat? (Y)es/(N)o [Yes]: n

#### Explain the change

> ^C again to exit

# aider chat started at 2026-12-02 08:00:00

> Aider v0.86.1
> Main model: claude-sonnet-5-5 with diff edit format

# aider chat started at 2026-12-03 14:30:00

> Aider v0.86.1
> Model: gpt-6.2-sol with whole edit format
> Git repo: .git with 44 files

#### /ask what does paginate return?

It returns a list of pages.

#### Details
Each page is a list.

> Tokens: 2.1k sent, 90 received.
`);
w(path.join(home, 'Projects', 'proj-a', '.aider.input.history'), `
# 2026-12-01 09:00:05.123456
+/add src/app.py

# 2026-12-01 09:01:10.500000
+Fix the off-by-one error in paginate()

# 2026-12-01 09:05:00.000001
+Now add a test
+for the empty list case

# 2026-12-01 09:06:00.000000
+/run pytest -q

# 2026-12-01 09:07:30.000000
+Explain the change

# 2026-12-03 14:30:20.000000
+/ask what does paginate return?
`);

// ~/code/clients/proj-b: an old Aider (exact numbers with commas, "request" cost) — a 2025 run (dropped) and a 2026 run.
w(path.join(home, 'code', 'clients', 'proj-b', '.aider.chat.history.md'), `
# aider chat started at 2025-03-10 10:00:00

> /usr/bin/aider --model gpt-4o
> Aider v0.75.0
> Main model: gpt-4o with diff edit format

#### old prompt

Old answer.

> Tokens: 1,000 sent, 100 received. Cost: $0.01 request, $0.01 session.

# aider chat started at 2026-02-10 10:00:00

> /usr/bin/aider --model gpt-4o
> Aider v0.75.0
> Main model: gpt-4o with diff edit format
> Git repo: .git with 10 files

#### hello

Hi!

> Tokens: 5,244 sent, 604 received. Cost: $0.02 request, $0.02 session.
`);

// Inside node_modules: never scanned.
w(path.join(home, 'Projects', 'proj-a', 'node_modules', 'pkg', '.aider.chat.history.md'), `
# aider chat started at 2026-05-01 10:00:00

#### should not be found
`);
// ~/.aider/analytics.json is an analytics id, not history.
w(path.join(home, '.aider', 'analytics.json'), JSON.stringify({ uuid: '00000000-0000-4000-8000-000000000000', permanently_disable: true }));
console.log('ok', home);
