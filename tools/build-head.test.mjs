// W75: after a compaction Claude Code brings a command back cut at about 5,000 tokens (about
// 19,600 characters of build.md), so the line telling the session to read the rest again must sit
// well inside that start, and the sections it names must exist.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const MD = readFileSync(process.env.SHIP_MD ?? new URL('../claude/commands/build.md', import.meta.url), 'utf8');

test('the compaction line sits in the first 4,000 characters and names sections that exist', () => {
  const at = MD.indexOf('After a compaction this file comes back cut');
  assert.ok(at >= 0, 'build.md has the compaction line');
  assert.ok(at < 4000, `compaction line at character ${at}`);
  const line = MD.slice(at, MD.indexOf('\n\n', at)).replace(/\s+/g, ' ');
  assert.match(line, /Read `~\/\.claude\/commands\/build\.md` again from section 4 to the end of section 6/);
  for (const n of [4, 5, 6]) assert.match(MD, new RegExp(`^## ${n}\\. `, 'm'), `section ${n} exists`);
});
