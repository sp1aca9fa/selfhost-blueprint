// W75: after a compaction Claude Code brings a command back cut at about 5,000 tokens (about
// 19,600 characters of build.md), or drops it when the shared budget is spent. The head line tells
// the session to read the rest again; the hand-off carries the same line for a session whose copy
// never came back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const MD = readFileSync(process.env.SHIP_MD ?? new URL('../claude/commands/build.md', import.meta.url), 'utf8');
const WRAP = readFileSync(new URL('../claude/commands/wrap.md', import.meta.url), 'utf8');
const flat = (t) => t.replace(/\s+/g, ' ');

test('the compaction line sits in the first 4,000 characters and sends the session to the end of the file', () => {
  const at = MD.indexOf('After a compaction this file comes back cut');
  assert.ok(at >= 0, 'build.md has the compaction line');
  assert.ok(at < 4000, `compaction line at character ${at}`);
  const line = flat(MD.slice(at, MD.indexOf('\n\n', at)));
  assert.match(line, /Read `~\/\.claude\/commands\/build\.md` again from the section the cut copy stops in to the end of the file/);
  assert.match(line, /all of it if no copy came back/);
});

test('the hand-off carries the re-read line, in build.md and in /wrap', () => {
  assert.match(flat(MD), /while a task follows this file, the line "on resume: Read `~\/\.claude\/commands\/build\.md` again"/);
  assert.match(flat(WRAP), /while a task follows `\/build`: "Read `~\/\.claude\/commands\/build\.md` again"/);
});
