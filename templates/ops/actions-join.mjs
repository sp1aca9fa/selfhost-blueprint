#!/usr/bin/env node
// actions-join.mjs: the notes on one item of an actions list become one file, and one line in the list.
//   actions-join.mjs <actions.md>                    names each item with 3 notes or more, and each step with one
//   actions-join.mjs <actions.md> <id> [<note>...]   joins the notes on <id> (all, or those named, in that order)
// A phone session's `todo-file note` files each comment as an item of its own (title "VM note on <id>"), so a document
// sent in pieces fills the list. Joining: every note's text, word for word, goes to actions/detail/<id>-notes.md (added
// at its end when the file is there), the item gets one line that links it, and each note is closed with the list
// code's own done, which keeps its file in actions/detail/. "part 3b of 7" in a note's first line gives the order.
// The text stays unchecked data: joining checks nothing. A note with an owner's line is refused: Claude answers it first.
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ITEM_MAX_LINES, build, check, doneItem, formatItem, itemsDir, lineCount, loadItems } from './actions-index.mjs';

const MANY = 3;
const open = (dir) => loadItems(dir).filter((i) => !i.error && i.header.status !== 'done');
const targetOf = (i) => /^VM note on ([A-Za-z0-9][A-Za-z0-9-]*)$/.exec(i.header.title ?? '')?.[1];
const number = (id) => Number(/\d+$/.exec(id)?.[0] ?? 0);
const part = (i) => {
  const m = /\bpart (\d+)([a-z]?) of \d+/i.exec(i.body);
  return m ? Number(m[1]) + (m[2] ? (m[2].toLowerCase().charCodeAt(0) - 96) / 100 : 0) : Infinity;
};
const inOrder = (a, b) => (part(a) === part(b) ? number(a.header.id) - number(b.header.id) : part(a) - part(b));

export function overview(indexPath) {
  const items = open(itemsDir(indexPath)), by = new Map();
  for (const i of items) if (targetOf(i)) by.set(targetOf(i), [...(by.get(targetOf(i)) ?? []), i.header.id]);
  return [...by].map(([id, notes]) => ({ id, notes, kind: items.find((i) => i.header.id === id)?.header.kind }))
    .filter((r) => r.notes.length >= MANY || r.kind === 'step');
}

export function joinNotes(indexPath, id, ids = []) {
  build(indexPath);
  const problems = check(indexPath);
  if (problems.length) throw new Error(`the list is not clean, nothing joined: ${problems[0]}`);
  const dir = itemsDir(indexPath), items = open(dir);
  const target = items.find((i) => i.header.id === id);
  if (!target) throw new Error(`no open item ${id}`);
  const all = items.filter((i) => targetOf(i) === id).sort(inOrder);
  const notes = ids.length ? ids.map((n) => all.find((i) => i.header.id === n) ?? n) : all;
  const wrong = notes.find((n) => typeof n === 'string');
  if (wrong) throw new Error(`${wrong} is no open note on ${id}`);
  if (new Set(notes).size !== notes.length) throw new Error('a note is named twice');
  if (!notes.length) throw new Error(`no open note on ${id}`);
  const owner = notes.find((n) => /^\s*> owner:/im.test(n.body));
  if (owner) throw new Error(`${owner.header.id} holds an owner's line: answer it first`);

  const name = `${id}-notes.md`, file = join(dir, 'detail', name);
  const link = `All its notes, in order: [detail/${name}](detail/${name})`;
  const body = target.body.includes(link) ? target.body : `${target.body.replace(/\n+$/, '')}\n\n${link}\n`;
  const text = formatItem(target.header, body);
  if (lineCount(text) > ITEM_MAX_LINES) throw new Error(`${id} has no room for the link (over ${ITEM_MAX_LINES} lines)`);
  const before = existsSync(file) ? readFileSync(file, 'utf8').replace(/\n+$/, '')
    : `# Notes on ${id}: ${target.header.title}\n\nJoined word for word from the notes named in each heading. Not checked by the joining.`;
  const pieces = notes.map((n) => `## ${n.header.id} (${n.header.date})\n\n${n.body.replace(/^\n+|\n+$/g, '')}`);
  writeFileSync(file, `${[before, ...pieces].join('\n\n')}\n`);
  writeFileSync(join(dir, target.file), text);
  for (const n of notes) doneItem(indexPath, n.header.id, `joined word for word into actions/detail/${name}`);
  build(indexPath);
  return { file, notes: notes.map((n) => n.header.id) };
}

function main([path, id, ...ids]) {
  if (!path) {
    process.stderr.write('usage: actions-join.mjs <actions.md> [<id> [<note>...]]\n');
    return 2;
  }
  try {
    if (id) {
      const r = joinNotes(path, id, ids);
      process.stdout.write(`${r.notes.length} joined into ${r.file}: ${r.notes.join(' ')}\n`);
    } else {
      const rows = overview(path);
      for (const r of rows) process.stdout.write(`${r.id}: ${r.notes.length} (${r.notes.join(' ')})${r.kind === 'step' ? ' a step: put each correction in the step itself' : ''}\n`);
      if (!rows.length) process.stdout.write('nothing to join\n');
    }
    return 0;
  } catch (e) {
    process.stderr.write(`actions-join: ${e.message}\n`);
    return 1;
  }
}
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
