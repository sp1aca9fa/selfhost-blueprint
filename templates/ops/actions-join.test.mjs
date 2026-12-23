import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { END, START, build, check, formatItem } from './actions-index.mjs';
import { joinNotes, overview } from './actions-join.mjs';

function list(t, notes) {
  const root = mkdtempSync(join(tmpdir(), 'actions-join-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const index = join(root, 'actions.md'), dir = join(root, 'actions');
  mkdirSync(join(dir, 'detail'), { recursive: true });
  writeFileSync(join(dir, '_config.json'), JSON.stringify({
    sections: [{ kind: 'step', heading: 'A. Steps', checkbox: true }, { kind: 'comment', heading: 'D. Comments' }],
    doneHeadings: { step: 'A. Done', comment: 'C. Read' },
  }));
  writeFileSync(index, `# List\n\n${START}\n${END}\n`);
  writeFileSync(join(root, 'actions-done.md'), '# Done\n\n## A. Done\n\n## C. Read\n');
  const put = (id, kind, title, body) => writeFileSync(join(dir, `${id}.md`), formatItem({ id, kind, title, date: '2026-12-24' }, `\n${body}\n`));
  put('V1', 'step', 'A step', 'Do it.');
  put('V2', 'comment', 'A design', 'Its parts are in the notes.');
  for (const [id, target, body] of notes) put(id, 'comment', `VM note on ${target}`, body);
  build(index);
  assert.deepEqual(check(index), []);
  return { index, dir, read: (p) => readFileSync(join(root, p), 'utf8') };
}
const PARTS = [['V9', 'V2', 'part 2 of 3\n  tail  end'], ['V10', 'V2', 'part 1b of 3'], ['V11', 'V2', 'part 1a of 3'], ['V12', 'V2', 'no number']];

test('the pieces go into one file by their part, word for word, and the notes are closed', (t) => {
  const l = list(t, PARTS);
  assert.deepEqual(joinNotes(l.index, 'V2').notes, ['V11', 'V10', 'V9', 'V12']);
  const text = l.read('actions/detail/V2-notes.md');
  assert.ok(text.includes('part 2 of 3\n  tail  end\n'));
  assert.ok(text.indexOf('part 1a') < text.indexOf('part 1b') && text.indexOf('part 1b') < text.indexOf('part 2'));
  for (const id of ['V9', 'V10', 'V11', 'V12']) {
    assert.ok(!existsSync(join(l.dir, `${id}.md`)) && existsSync(join(l.dir, 'detail', `${id}.md`)));
  }
  assert.ok(!l.read('actions.md').includes('VM note on'));
  assert.deepEqual(check(l.index), []);
});

test('a second join adds to the file and leaves one link in the item', (t) => {
  const l = list(t, PARTS);
  joinNotes(l.index, 'V2', ['V9']);
  joinNotes(l.index, 'V2');
  const text = l.read('actions/detail/V2-notes.md');
  assert.equal(text.match(/^## V/gm).length, 4);
  assert.equal(l.read('actions/V2.md').match(/All its notes/g).length, 1);
});

test('refused with nothing changed: a wrong id, a note of another item, one named twice, an owner line', (t) => {
  const l = list(t, [...PARTS, ['V13', 'V1', 'x'], ['V14', 'V1', 'y\n\n> owner: no']]);
  const before = l.read('actions.md');
  assert.throws(() => joinNotes(l.index, 'V99'), /no open item V99/);
  assert.throws(() => joinNotes(l.index, 'V2', ['V13']), /V13 is no open note on V2/);
  assert.throws(() => joinNotes(l.index, 'V2', ['V9', 'V9']), /named twice/);
  assert.throws(() => joinNotes(l.index, 'V1'), /owner's line/);
  assert.equal(l.read('actions.md'), before);
  assert.ok(!existsSync(join(l.dir, 'detail', 'V1-notes.md')) && !existsSync(join(l.dir, 'detail', 'V2-notes.md')));
});

test('the overview names an item with three notes, and a step with one', (t) => {
  const l = list(t, [...PARTS, ['V13', 'V1', 'x'], ['V15', 'V9', 'a note on a note']]);
  assert.deepEqual(overview(l.index).map((r) => [r.id, r.notes.length, r.kind]).sort(), [['V1', 1, 'step'], ['V2', 4, 'comment']]);
});
