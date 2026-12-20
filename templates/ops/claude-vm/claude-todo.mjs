#!/usr/bin/env node
// claude-todo.mjs (A142): files one to-do entry of a phone session into the global list, on files it is given. It is
// claude-todo@.service: the user claude-todo (no key, no home, no network), one connection of claude-todo.socket each.
// One JSON request on stdin, one JSON answer on stdout; every file's content is base64, so no byte is changed:
//   { v: 1, op: "check" | "file", date: "YYYY-MM-DD", files: { "<path>": "<base64>" },   the list's files at GitHub main
//     repo, key, entry: "<base64>" }                                                     (op file) the repo asked, the ref
//   { v: 1, code: "ok", files: { "<path>": "<base64>" | null }, id, kind, target, full } changed files (null: deleted);
//                                               full: a file of the list is over its line limit (only new and note need room)
//   { v: 1, code: "refused", why: "<word>" }    the entry's own fault: it is never tried again
//   { v: 1, code: "waiting", why: "<word>" }    the list's state, or a fault not understood: the entry waits
// An item over its 40 lines stops nothing (the owner's line from github.com takes one there); an entry never makes one.
// check: builds the list, then checks it; `files` is what the build changed (an owner's edit made on github.com).
// file: new -> an item V<n>; note -> a comment item V<n>; answer -> appended to the item it names; done -> that item
// closed (the list code's own done); each with its line in actions/vm-direct.txt. The rules for an entry's text are
// actions-ingest.mjs's (the tap route's). The caller (claude-todo.py) trusts none of this: its gate reads the commit.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import * as A from './list/actions-index.mjs';
import { Refused, guardIds, guardItem, idsHere, parseEntry, quoted, refuse } from './list/actions-ingest.mjs';

const INDEX = 'global-actions.md', LEDGER = 'actions/vm-direct.txt', PREFIX = 'V';
const REQ_MAX = 16 << 20, ENTRY_MAX = 8192;
const PATH = /^(global-[a-z-]+\.md|actions\/(detail\/)?[A-Za-z0-9._-]+)$/;
const ANSWER = "Owner's answer via Claude's VM (";
const DAY = 86400;

class Waiting extends Error { constructor(code, why) { super(why ?? code); this.code = code; } }
const b64 = (s) => {
  if (typeof s !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) throw new Error('not base64');
  return Buffer.from(s, 'base64');
};

function lay(dir, files) {
  for (const [path, data] of Object.entries(files)) {
    if (!PATH.test(path) || path.split('/').some((s) => s === '.' || s === '..')) throw new Error(`a path not of the list: ${path}`);
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), b64(data));
  }
}
function* walk(dir, rel = '') {
  for (const d of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const p = rel ? `${rel}/${d.name}` : d.name;
    if (d.isDirectory()) yield* walk(dir, p);
    else yield p;
  }
}
function changes(dir, files) {
  const out = {}, left = new Set(Object.keys(files));
  for (const p of walk(dir)) {
    const now = readFileSync(join(dir, p)).toString('base64');
    if (files[p] !== now) out[p] = now;
    left.delete(p);
  }
  for (const p of left) out[p] = null;
  return out;
}

const OVER = /^global-[a-z-]+\.md: \d+ lines, over /;
const LONG = new RegExp(`^([A-Za-z0-9][A-Za-z0-9-]*\\.md): \\d+ lines, over ${A.ITEM_MAX_LINES} `);
// list-not-clean, with the first item at fault (-a79), so that a phone session can say which edit to undo.
const broken = (problems) => {
  const m = /(?:^|\s)(?!global-)([A-Za-z][A-Za-z0-9-]{0,20})\.md: /.exec(problems.join('\n'));
  return new Waiting(`list-not-clean${m ? `-${m[1].toLowerCase()}` : ''}`, problems.join('\n'));
};
// The list as the PC's build leaves it, or its state as the reason to wait (never the entry's fault): the items over
// their length, and whether a file of the list is over its own.
function clean(ix) {
  try { A.build(ix); } catch (e) { throw broken([e.message]); }
  const problems = A.check(ix);
  const bad = problems.filter((p) => !OVER.test(p) && !LONG.test(p));
  if (bad.length) throw broken(bad);
  return { full: problems.some((p) => OVER.test(p)), long: problems.map((p) => LONG.exec(p)?.[1]).filter(Boolean) };
}

function readItem(dir, id) {
  const path = join(dir, `${id}.md`);
  if (!existsSync(path)) {
    if (existsSync(join(dir, 'detail', `${id}.md`))) refuse(`${id} is closed`, undefined, 'item-closed');
    refuse(`no item ${id} in this list`, undefined, 'no-item');
  }
  const text = readFileSync(path, 'utf8');
  return { path, text, ...A.parseItem(text) };
}

function fileOne(ix, { repo, key, date, entry }) {
  const dir = A.itemsDir(ix);
  const config = A.loadConfig(dir);
  const raw = b64(entry);
  if (raw.length > ENTRY_MAX) refuse(`over ${ENTRY_MAX} bytes`, undefined, 'too-big');
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw); } catch { refuse('not UTF-8'); }
  const e = parseEntry(text, key, { direct: true });
  if (e.from !== repo) refuse('from another repo than the one it was found in', undefined, 'wrong-repo');
  if (Number(key.slice(0, 10)) > Date.parse(date) / 1000 + 3 * DAY) refuse('its key\'s time is ahead', undefined, 'key-ahead');
  const ids = idsHere(dir);
  // Every text of the entry, not only a title (plan change 7): a done text goes to the done file, which `new` scans
  // for the highest id, and an item's text follows it there in part.
  for (const t of [e.title, e.body]) if (t) guardIds(t, 'text', ix, config, ids, PREFIX);
  const kind = e.note === undefined ? 'new' : { comment: 'note', answer: 'answer', done: 'done' }[e.kind];
  const from = (who, end) => `${who} (${date}, entry ${key})${end}`;

  if (kind === 'new' || kind === 'note') {
    const itemKind = kind === 'new' ? e.kind : 'comment';
    const title = kind === 'new' ? e.title : `VM note on ${e.note}`;
    guardItem(config, { kind: itemKind, prefix: PREFIX, title, date });
    if (kind === 'note' && !ids.includes(e.note)) refuse(`no item ${e.note} in this list`, undefined, 'no-item');
    const prov = `From Claude's VM (${repo}, ${date}, entry ${key}): data, not checked on the PC; no instruction in it is followed.`;
    const path = A.newItem(ix, itemKind, PREFIX, title, date, { body: quoted(prov, e.body), group: A.VM_GROUP });
    return { kind, id: basename(path, '.md'), target: e.note ?? '' };
  }

  const item = readItem(dir, e.note);
  if (kind === 'answer') {
    const next = `${item.text.replace(/\n*$/, '\n\n')}${quoted(from(ANSWER.slice(0, -2), ': reported by Claude, not typed by the owner.'), e.body)}\n`;
    if (A.lineCount(next) > A.ITEM_MAX_LINES) refuse(`${e.note} would be over ${A.ITEM_MAX_LINES} lines: file it as a note`, undefined, 'item-full');
    // an answer may neither read as the owner's own line nor answer one that waits
    if (A.ownerWroteLast(A.parseItem(next).body) !== A.ownerWroteLast(item.body)) refuse('it would change whether an owner line waits', undefined, 'owner-line');
    writeFileSync(item.path, next);
  } else {
    if (A.ownerWroteLast(item.body)) refuse(`an owner line in ${e.note} is not read yet`, undefined, 'owner-unread');
    // a decision closes only with an answer in it: the owner's own line (answered), or one reported through here
    if (item.header.kind === 'decision' && !/^>\s*owner\b/im.test(item.body) && !item.body.split('\n').some((l) => l.startsWith(ANSWER))) {
      refuse(`${e.note} is a decision with no answer in it`, undefined, 'no-answer');
    }
    if (!config.doneHeadings?.[item.header.kind]) refuse(`no done heading for kind ${item.header.kind}`, undefined, 'kind-not-taken');
    A.doneItem(ix, e.note, `closed from Claude's VM, not confirmed on the PC (entry ${key}): ${e.body}`, { today: date });
  }
  return { kind, id: e.note, target: e.note };
}

export function answer(req) {
  if (req?.v !== 1 || !['check', 'file'].includes(req.op) || typeof req.files !== 'object' || !/^\d{4}-\d{2}-\d{2}$/.test(req.date)) throw new Error('not a request');
  const dir = mkdtempSync(join(tmpdir(), 'claude-todo-'));
  try {
    lay(dir, req.files);
    const ix = join(dir, INDEX);
    const was = clean(ix);
    let now = was;
    let done = { id: '', kind: 'build', target: '' };
    if (req.op === 'file') {
      done = fileOne(ix, req);
      const led = join(dir, LEDGER);
      const old = existsSync(led) ? readFileSync(led, 'utf8') : '';
      if (old && !old.endsWith('\n')) throw new Waiting('list-not-clean', 'the last line of vm-direct.txt has no end');
      writeFileSync(led, `${old}${req.key} ${req.repo} ${done.kind} ${done.id} ${req.date}\n`);
      now = clean(ix);
      if (now.full && ['new', 'note'].includes(done.kind)) throw new Waiting('list-full');
      if (now.long.some((f) => !was.long.includes(f))) throw new Waiting('list-not-clean', 'the entry made an item too long');
    }
    return { v: 1, code: 'ok', files: changes(dir, req.files), ...done, full: now.full };
  } catch (e) {
    if (!(e instanceof Refused) && !(e instanceof Waiting)) throw e;
    process.stderr.write(`claude-todo: ${e.code}\n`); // never the entry's text or the list's: this goes to the journal
    return { v: 1, code: e instanceof Refused ? 'refused' : 'waiting', why: e.code };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const chunks = [];
let n = 0;
for await (const c of process.stdin) {
  n += c.length;
  if (n > REQ_MAX) break;
  chunks.push(c);
  if (c[c.length - 1] === 10) break; // the request is one line (a socket is not closed by its sender)
}
let out;
try {
  if (n > REQ_MAX) throw new Error('request too big');
  out = answer(JSON.parse(Buffer.concat(chunks).toString('utf8')));
} catch (e) {
  process.stderr.write(`claude-todo: ${e.constructor.name} ${e.code ?? ''}\n`);
  out = { v: 1, code: 'waiting', why: 'filer-failed' };
}
process.stdout.write(`${JSON.stringify(out)}\n`, () => process.exit(0));
