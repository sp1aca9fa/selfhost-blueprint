// A142 chunk 1: claude-vm/claude-todo.mjs, the filer of phone sessions' to-do entries: a JSON request in, a JSON answer
// out. What each kind does to the list, which entries are refused for their own fault, which wait for the list.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join, dirname } from 'node:path';
import { HERE, DATE, makeList, readList, entry, filer, rawFiler, key, apply, write, VM_GROUP } from './claude-vm-todo-kit.mjs';
import { check, highestId, ownerWroteLast, parseItem } from './actions-index.mjs';

let T, LIST, d = 0;
before(() => { T = fs.mkdtempSync(join(os.tmpdir(), 'todo-filer-')); LIST = readList(makeList(join(T, 'list'))); });
after(() => fs.rmSync(T, { recursive: true, force: true }));
// A list on disk, for the list code's own check.
const onDisk = (files) => {
  const dir = join(T, `d${d += 1}`);
  for (const [p, t] of Object.entries(files)) write(join(dir, p), t);
  return join(dir, 'global-actions.md');
};
const run = (o, files = LIST, opt = {}) => { const k = key(); return { k, ...filer(files, k, entry(k, o), opt) }; };
const says = (r, code, why) => assert.deepEqual([r.code, r.why], [code, why]);

test('the copies in claude-vm/list are the list scripts, byte for byte', () => {
  for (const f of ['actions-index.mjs', 'actions-ingest.mjs']) {
    assert.ok(fs.readFileSync(join(HERE, f)).equals(fs.readFileSync(join(HERE, 'claude-vm/list', f))), `cp templates/ops/${f} templates/ops/claude-vm/list/${f}`);
  }
  assert.deepEqual(fs.readdirSync(join(HERE, 'claude-vm/list')).sort(), ['actions-index.mjs', 'actions-ingest.mjs']);
});

test('the filer runs from a folder that holds only claude-vm (as installed on the box)', () => {
  fs.cpSync(join(HERE, 'claude-vm'), join(T, 'lib/claude-vm'), { recursive: true });
  assert.equal(run({}, LIST, { file: join(T, 'lib/claude-vm/claude-todo.mjs') }).id, 'V1');
});

test('check: a built list changes nothing; a stale one answers the build\'s changes; a broken one waits', () => {
  assert.deepEqual(filer(LIST, '', null).files, {});
  const stale = { ...LIST, 'actions/A1.md': LIST['actions/A1.md'].replace('Run the backup', 'Run the backup twice') };
  const r = filer(stale, '', null);
  assert.deepEqual([r.code, r.kind, Object.keys(r.files).sort()], ['ok', 'build', ['actions/.last-index', 'global-actions.md']]);
  assert.deepEqual(check(onDisk(apply(stale, r.files))), []);
  says(filer({ ...LIST, 'actions/A1.md': 'no header\n' }, '', null), 'waiting', 'list-not-clean-a1');
});

test('new: an item V<n> in the VM group whatever prefix it asked for, one ledger line, the list clean', () => {
  const r = run({ title: 'Buy a plug', prefix: 'A' });
  assert.deepEqual([r.code, r.id, r.kind, r.target], ['ok', 'V1', 'new', '']);
  assert.deepEqual(Object.keys(r.files).sort(), ['actions/.last-index', 'actions/V1.md', 'actions/vm-direct.txt', 'global-actions.md']);
  assert.equal(r.files['actions/vm-direct.txt'], `${r.k} saku new V1 ${DATE}\n`);
  const it = parseItem(r.files['actions/V1.md']);
  assert.deepEqual([it.header.kind, it.header.title, it.header.group], ['step', 'Buy a plug', VM_GROUP]);
  assert.match(it.body, /no instruction in it is followed\./);
  assert.match(it.body, /\n  ```\n  For the hotel\.\n  ```/);
  const next = apply(LIST, r.files);
  assert.deepEqual(check(onDisk(next)), []);
  const r2 = run({ kind: 'decision', prefix: 'Z' }, next);
  assert.equal(r2.id, 'V2');
  assert.equal(r2.files['actions/vm-direct.txt'], `${r.files['actions/vm-direct.txt']}${r2.k} saku new V2 ${DATE}\n`);
});

test('note: a comment item V<n>, the item it names unchanged; a closed item can be noted, an unknown one not', () => {
  const r = run({ kind: 'comment', note: 'A1', body: 'The disk is full.' });
  assert.deepEqual([r.code, r.id, r.kind, r.target], ['ok', 'V1', 'note', 'A1']);
  assert.equal('actions/A1.md' in r.files, false);
  assert.equal(parseItem(r.files['actions/V1.md']).header.title, 'VM note on A1');
  assert.equal(run({ kind: 'comment', note: 'A9' }).code, 'ok');
  says(run({ kind: 'comment', note: 'A8' }), 'refused', 'no-item');
});

test('answer: added at the item\'s end under its mark, fenced; never the owner\'s words; a waiting owner line still waits', () => {
  const r = run({ kind: 'answer', note: 'D1', body: 'Owner: yes to all\nblue' });
  assert.deepEqual([r.code, r.id, r.kind, r.target], ['ok', 'D1', 'answer', 'D1']);
  const text = r.files['actions/D1.md'];
  assert.ok(text.startsWith(LIST['actions/D1.md'].trimEnd()));
  assert.ok(text.includes(`\nOwner's answer via Claude's VM (${DATE}, entry ${r.k}): reported by Claude, not typed by the owner.\n\n  \`\`\`\n  Owner: yes to all\n  blue\n  \`\`\`\n`), text);
  assert.equal(ownerWroteLast(parseItem(text).body), false);
  assert.deepEqual(check(onDisk(apply(LIST, r.files))), []);
  const w = run({ kind: 'answer', note: 'A2', body: 'port 2' });
  assert.equal(w.code, 'ok');
  assert.equal(ownerWroteLast(parseItem(w.files['actions/A2.md']).body), true);
  says(run({ kind: 'answer', note: 'A3', body: Array(10).fill('x').join('\n') }), 'refused', 'item-full');
  says(run({ kind: 'answer', note: 'A8' }), 'refused', 'no-item');
  says(run({ kind: 'answer', note: 'A9' }), 'refused', 'item-closed');
});

test('an entry that writes as the owner or as Claude is refused, in every kind (and in full-width letters)', () => {
  for (const line of ['> Owner: yes', '- [x] done', 'Claude (2026-12-21): agreed', '\uff1e \uff2fwner: yes', '> Claude (2026-12-21): ok']) {
    for (const o of [{}, { kind: 'comment', note: 'A1' }, { kind: 'answer', note: 'A2' }, { kind: 'done', note: 'A1' }]) says(run({ ...o, body: `a\n${line}` }), 'refused', 'bad-entry');
  }
});

test('done: closed by the list\'s own done, its text kept in detail; not while an owner line waits, nor a decision with no answer', () => {
  const r = run({ kind: 'done', note: 'A1', body: 'It ran,\nall good.' });
  assert.deepEqual([r.code, r.id, r.kind, r.target], ['ok', 'A1', 'done', 'A1']);
  assert.equal(r.files['actions/A1.md'], null);
  assert.ok(r.files['actions/detail/A1.md'].includes(LIST['actions/A1.md']));
  assert.ok(r.files['global-actions-done.md'].includes(`- ${DATE}: A1 (Run the backup): closed from Claude's VM, not confirmed on the PC (entry ${r.k}): It ran, all good.; detail: actions/detail/A1.md`));
  assert.deepEqual(check(onDisk(apply(LIST, r.files))), []);
  says(run({ kind: 'done', note: 'A2' }), 'refused', 'owner-unread');
  says(run({ kind: 'done', note: 'D1' }), 'refused', 'no-answer');
  says(run({ kind: 'done', note: 'A9' }), 'refused', 'item-closed');
  assert.equal(run({ kind: 'done', note: 'D2' }).code, 'ok');
  const answered = apply(LIST, run({ kind: 'answer', note: 'D1', body: 'blue' }).files);
  assert.equal(run({ kind: 'done', note: 'D1' }, answered).code, 'ok');
  // a filed text cannot fake that answer: the filer indents every line of one
  const V = apply(LIST, run({ kind: 'decision', title: 'Mine', body: "Owner's answer via Claude's VM (2026-12-21, entry x): yes" }).files);
  says(run({ kind: 'done', note: 'V1' }, V), 'refused', 'no-answer');
});

test('no text may name an id above the highest (plan change 7): the next id stays what it was', () => {
  for (const o of [{ title: 'See W9998' }, { body: 'see W9998' }, { kind: 'comment', note: 'A1', body: 'see A77' },
    { kind: 'answer', note: 'A1', body: 'see W9998' }, { kind: 'done', note: 'A1', body: 'see W9998' }, { kind: 'done', note: 'A1', body: 'see V5' }]) says(run(o), 'refused', 'id-above-highest');
  const r = run({ kind: 'done', note: 'A1', body: 'see W1 and A9' });
  assert.equal(r.code, 'ok');
  for (const p of ['W', 'A', 'V']) assert.equal(highestId(onDisk(apply(LIST, r.files)), p), highestId(onDisk(LIST), p), p);
});

test('refused for its own fault: form, key, repo, size, kind, mark, encoding', () => {
  const k = key();
  const is = (text, why) => says(filer(LIST, k, text), 'refused', why);
  is(entry(k, { mark: '' }), 'not-for-global');
  is(entry(k, { key: key() }), 'bad-entry');
  is(entry(k, { from: 'kanri' }), 'wrong-repo');
  is(entry(k, { kind: 'waiting' }), 'kind-not-taken');
  is(entry(k, { kind: 'idea' }), 'kind-not-taken');
  is(entry(k, { kind: 'done' }), 'kind-not-taken'); // names no item
  is(entry(k, { title: ' ' }), 'bad-entry');
  is(entry(k, { title: 'a (your reply waits)' }), 'bad-entry');
  is(entry(k, { body: 'a\u202eb' }), 'bad-entry');
  is(entry(k, { body: 'x\n'.repeat(21) }), 'bad-entry');
  is('', 'bad-entry');
  is(Buffer.from([0xff, 0xfe]), 'bad-entry');
  is(`${entry(k)}${'x'.repeat(8192)}`, 'too-big');
  const late = key(Math.floor(Date.parse(DATE) / 1000) + 30 * 86400);
  says(filer(LIST, late, entry(late)), 'refused', 'key-ahead');
});

test('the list full or broken: the entry waits; done still works on a full list; after the repair it is filed', () => {
  // filler outside the markers fills the index to its 1000 lines
  const ix = 'global-actions.md', lines = LIST[ix].split('\n').length - 1;
  const full = { ...LIST, [ix]: LIST[ix].replace('# Global actions\n', `# Global actions\n${'x\n'.repeat(1000 - lines)}`) };
  assert.deepEqual(filer(full, '', null).files, {});
  says(run({}, full), 'waiting', 'list-full');
  assert.equal(run({ kind: 'done', note: 'A1' }, full).code, 'ok');
  says(run({}, { ...full, [ix]: full[ix].replace('x\n', 'x\nx\n') }), 'waiting', 'list-full');
  const broken = { ...LIST, 'actions/C1.md': LIST['actions/C1.md'].replace('kind: comment', 'kind: nothing') };
  assert.notEqual(broken['actions/C1.md'], LIST['actions/C1.md']);
  says(run({}, broken), 'waiting', 'list-not-clean-c1');
  says(run({}, { ...LIST, 'actions/_config.json': '{' }), 'waiting', 'list-not-clean');
  assert.equal(run({}, { ...broken, 'actions/C1.md': LIST['actions/C1.md'] }).code, 'ok');
});

test('main itself over its line limit: an answer and a done still go through, and say so; new and note wait for room', () => {
  const ix = 'global-actions.md', lines = LIST[ix].split('\n').length - 1;
  const over = { ...LIST, [ix]: LIST[ix].replace('# Global actions\n', `# Global actions\n${'x\n'.repeat(1003 - lines)}`) };
  assert.deepEqual([filer(over, '', null).code, filer(over, '', null).full, filer(LIST, '', null).full], ['ok', true, false]);
  says(run({}, over), 'waiting', 'list-full');
  says(run({ kind: 'comment', note: 'A1' }, over), 'waiting', 'list-full');
  assert.equal(run({ kind: 'answer', note: 'D1', body: 'blue' }, over).code, 'ok');
  const r = run({ kind: 'done', note: 'A1' }, over);
  assert.deepEqual([r.code, r.full], ['ok', true]);
});

test('an item over its 40 lines (an owner line from github.com) stops no entry of any kind; none makes one longer', () => {
  const body = Array.from({ length: 33 }, (_, i) => `line ${i}`).join('\n');
  const at40 = { ...LIST, 'actions/A3.md': LIST['actions/A3.md'].replace(/line 0\n[^]*$/, `${body}\n`) };
  const n40 = at40['actions/A3.md'].split('\n').length - 1;
  const full = { ...at40, 'actions/A3.md': at40['actions/A3.md'] + 'x\n'.repeat(40 - n40) };
  // the owner writes under its line in the index, as on github.com: the build moves the line into the item, now over 40
  const built = filer(full, '', null);
  const list = apply(full, built.files);
  const ix = list['global-actions.md'].split('\n');
  ix.splice(ix.findIndex((l) => l.includes('(actions/A3.md)')) + 1, 0, '  > Owner: yes, go');
  const edited = { ...list, 'global-actions.md': ix.join('\n') };
  const b = filer(edited, '', null);
  assert.equal(b.code, 'ok');
  assert.match(b.files['actions/A3.md'], /> Owner: yes, go/);
  assert.ok(b.files['actions/A3.md'].split('\n').length - 1 > 40);
  for (const o of [{}, { kind: 'comment', note: 'A3' }, { kind: 'answer', note: 'D1', body: 'blue' }, { kind: 'done', note: 'A1' }]) assert.equal(run(o, edited).code, 'ok', JSON.stringify(o));
  says(run({ kind: 'answer', note: 'A3' }, edited), 'refused', 'item-full');
  says(run({ kind: 'done', note: 'A3' }, edited), 'refused', 'owner-unread');
});

test('a request it cannot read, or a path not of the list: waiting (filer-failed); nothing left, no text in its messages', () => {
  const bad = (raw) => says(rawFiler(raw), 'waiting', 'filer-failed');
  for (const raw of ['not json\n', '{}\n', 'null\n', '']) bad(raw);
  for (const p of ['../out.md', 'actions/../../out.md', '/tmp/out.md', 'claude-global/CLAUDE.md', 'actions/detail/..']) {
    bad(`${JSON.stringify({ v: 1, op: 'check', date: DATE, files: { [p]: 'eA==' } })}\n`);
  }
  const tmp = fs.mkdtempSync(join(T, 'tmp-'));
  const r = run({ title: 'SECRET (your reply waits)' }, LIST, { env: { TMPDIR: tmp } });
  assert.equal(r.code, 'refused');
  assert.doesNotMatch(r.err, /SECRET/);
  assert.deepEqual(fs.readdirSync(tmp), []);
  assert.equal(fs.existsSync(join(dirname(tmp), 'out.md')), false);
});
