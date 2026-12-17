process.env.TZ = 'Europe/Berlin'; // fixtures were written in this time zone; day and year boundaries depend on it
// SKILL.md must stay installable by `npx skills` and readable by every agent: valid frontmatter, short description.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('SKILL.md frontmatter', () => {
  const s = fs.readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const m = s.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(m, 'frontmatter present');
  const fields = {};
  for (const line of m[1].split('\n')) {
    const kv = line.match(/^([\w-]+):\s*(.*)$/);
    assert.ok(kv, `frontmatter line is key: value — ${line}`);
    let v = kv[2];
    // YAML would read an unquoted value starting with [ { * & ! | > % @ ` as something other than a string
    assert.ok(!/^[[{*&!|>%@`]/.test(v), `${kv[1]} must be quoted`);
    if (v.startsWith('"')) { assert.ok(v.endsWith('"'), `${kv[1]} closes its quote`); v = JSON.parse(v); }
    fields[kv[1]] = v;
  }
  assert.equal(fields.name, 'agents-wrapped');
  assert.ok(fields.description && fields.description.length <= 1024, `description ≤ 1024 chars (${fields.description?.length})`);
});
