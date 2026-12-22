// W75: after a compaction Claude Code brings a command back cut at about 5,000 tokens (about
// 19,600 characters of build.md), or drops it when the shared budget is spent. The head line tells
// the session to read the rest again; the hand-off carries the same line for a session whose copy
// never came back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
  // W104: a part read for the task in progress comes back too, named in the hand-off.
  assert.match(flat(MD), /A part read for the task in progress is read again after a compaction or on resume, before the task's next step; the hand-off's re-read line names it\./);
  assert.match(flat(WRAP), /build\.md` again", and each part of it the task is using, by name\)/);
});

test('each part the core names exists, and each part in build-parts/ is named by the core (W104)', () => {
  const md = process.env.SHIP_MD ?? fileURLToPath(new URL('../claude/commands/build.md', import.meta.url));
  const dir = join(dirname(md), 'build-parts');
  const named = [...new Set([...MD.matchAll(/`build-parts\/([0-9a-z-]+\.txt)`/g)].map((m) => m[1]))].sort();
  const present = readdirSync(dir).sort();
  assert.ok(named.length > 0, 'the core names no part');
  for (const f of named) assert.ok(existsSync(join(dir, f)), `the core names build-parts/${f}, which is missing`);
  assert.deepEqual(present, named, 'a file in build-parts/ that the core does not name is never read');
  for (const f of present) {
    const n = f.match(/^(\d+)-/)?.[1];
    assert.ok(n, `${f}: name starts with its section number`);
    if (f !== '5-worktree-carry.txt') assert.match(MD, new RegExp(`^## ${n}\\. \\(part\\) `, 'm'), `no (part) heading for ${f}`);
  }
});
