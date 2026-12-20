// A142: the shared kit of the claude-vm-todo-* tests: a small global list in the real list's form, entries as
// todo-file writes them, and the filer run as its unit runs it (one JSON line in, one out). No network.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, formatItem, VM_GROUP } from './actions-index.mjs';

export { VM_GROUP };
export const HERE = dirname(fileURLToPath(import.meta.url));
export const FILER = join(HERE, 'claude-vm/claude-todo.mjs');
export const DATE = '2026-12-21';
const T0 = Math.floor(Date.parse(DATE) / 1000);
let n = 0;
export const key = (t = undefined) => { n += 1; return `${t ?? T0 + n}-${crypto.randomBytes(8).toString('hex')}`; };
export const write = (p, text) => { fs.mkdirSync(dirname(p), { recursive: true }); fs.writeFileSync(p, text); };

const CONFIG = {
  sections: [
    { kind: 'step', heading: '## A. Steps', checkbox: true }, { kind: 'waiting', heading: '## Waiting', file: 'global-waiting.md' },
    { kind: 'decision', heading: '## B. Decisions' }, { kind: 'comment', heading: '## C. Comments' },
  ],
  doneHeadings: { step: 'Steps', waiting: 'Waiting', decision: 'Decisions', comment: 'Comments' },
};
const item = (dir, id, kind, title, body) => write(join(dir, `${id}.md`), formatItem({ id, kind, title, date: '2026-12-20' }, body));

// A list as the private repo holds it: steps A1 (plain), A2 (an owner line not read), A3 (a long one); decisions D1
// (no answer), D2 (the owner's answer, read); comment C1; waiting W1; A9 closed (detail only).
export function makeList(dir) {
  const a = join(dir, 'actions');
  write(join(a, '_config.json'), `${JSON.stringify(CONFIG, null, 2)}\n`);
  item(a, 'A1', 'step', 'Run the backup', 'Run it.\n');
  item(a, 'A2', 'step', 'Plug the cable', 'Plug it.\n\n> Owner: which port?\n');
  item(a, 'A3', 'step', 'A long one', `${Array.from({ length: 28 }, (_, i) => `line ${i}`).join('\n')}\n`);
  item(a, 'D1', 'decision', 'Blue or green', 'Which one?\n');
  item(a, 'D2', 'decision', 'Tea or coffee', 'Which one?\n\n> Owner: tea\n\nClaude (2026-12-20): tea it is.\n');
  item(a, 'C1', 'comment', 'A remark', 'Seen.\n');
  item(a, 'W1', 'waiting', 'A parcel', 'It comes later.\n');
  write(join(a, 'detail/A9.md'), '# A9: gone\n');
  write(join(dir, 'global-actions.md'), '# Global actions\n\n<!-- actions-index:start -->\n<!-- actions-index:end -->\n');
  write(join(dir, 'global-waiting.md'), '# Waiting\n\n<!-- actions-index:start -->\n<!-- actions-index:end -->\n');
  write(join(dir, 'global-actions-done.md'), '# Done\n\n## Steps\n\n## Waiting\n\n## Decisions\n\n## Comments\n');
  build(join(dir, 'global-actions.md'));
  return dir;
}
export function readList(dir) {
  const out = {};
  const walk = (rel) => {
    for (const d of fs.readdirSync(join(dir, rel), { withFileTypes: true })) {
      const p = rel ? `${rel}/${d.name}` : d.name;
      if (d.name === '.git') continue;
      if (d.isDirectory()) walk(p); else out[p] = fs.readFileSync(join(dir, p), 'utf8');
    }
  };
  walk('');
  return out;
}

// An entry as todo-file writes it. o: kind, prefix, title or note, body, from, mark ('' leaves "for: global" out).
export const entry = (k, o = {}) => `${['vm-todo 1', `key: ${o.key ?? k}`, `kind: ${o.kind ?? 'step'}`,
  `prefix: ${o.prefix ?? (o.note ? o.note.replace(/\d+$/, '') : 'A')}`, o.note ? `note: ${o.note}` : `title: ${o.title ?? 'Buy a plug'}`,
  `from: ${o.from ?? 'saku'}`, ...(o.mark === '' ? [] : ['for: global']), '---', o.body ?? 'For the hotel.'].join('\n')}\n`;

const enc = (files) => Object.fromEntries(Object.entries(files).map(([p, t]) => [p, Buffer.from(t).toString('base64')]));
// The filer on one raw request line: its answer, the files decoded, and its messages (err).
export function rawFiler(raw, { file = FILER, env = {} } = {}) {
  const r = spawnSync(process.execPath, [file], { input: raw, encoding: 'utf8', maxBuffer: 32 << 20, timeout: 60000,
    env: { PATH: '/usr/bin:/bin', TMPDIR: process.env.TMPDIR ?? '/tmp', ...env } });
  if (r.status !== 0) throw new Error(`the filer exited ${r.status}: ${r.stderr}`);
  const j = JSON.parse(r.stdout);
  if (j.files) j.files = Object.fromEntries(Object.entries(j.files).map(([p, t]) => [p, t === null ? null : Buffer.from(t, 'base64').toString('utf8')]));
  return { ...j, err: r.stderr };
}
// files {path: text}, the entry (text or bytes; null for op check).
export const filer = (files, k, text, { repo = 'saku', date = DATE, ...o } = {}) => rawFiler(`${JSON.stringify({ v: 1,
  op: text === null ? 'check' : 'file', date, files: enc(files), repo, key: k, entry: text === null ? undefined : Buffer.from(text).toString('base64') })}\n`, o);
export const apply = (files, changed) => Object.fromEntries(Object.entries({ ...files, ...changed }).filter(([, t]) => t !== null));
