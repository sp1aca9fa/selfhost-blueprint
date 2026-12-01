#!/usr/bin/env node
// Tighten-only check for Claude Code settings files (G33, docs/merge-gate/). Exits 0 only when
// every difference between the old and the new file moves a key in the table below the tight way.
// Anything else exits 1 and is named, an unknown key included. No dependencies.
//
//   node tools/settings-tighten.mjs --old <file|none> --new <file|none>
//
// Output: one line per difference, `tightens|loosens|unknown <path> <added|removed|changed> <entry>`,
// then one verdict line. `none` means the file does not exist on that side.
// Rules (G33 plan, section 2; the rows rest on templates/.claude/settings.json, docs/sandbox.md and
// docs/claude-setup.md):
// - Lists compare entries as exact strings, ignoring order and duplicates. A reworded entry is a
//   removal plus an addition. A non-string entry, or a container that changes type, is unknown.
// - Booleans are type-strict: only an explicit move to the tight value tightens ("true" or 1 never),
//   and a non-boolean old value makes any change unknown (the old file may have been skipped).
// - An added deny or ask entry must match RULE, an added deniedDomains entry DOMAIN; else unknown.
// - An added deny or ask entry naming a review tool or the rules it reads is unknown (REVIEWED).
// - The script never judges patterns: a narrower allow-side entry is still an added entry (exit 1).
// - A key not in the table, at any depth, is unknown when it changes and ignored when it does not.
// - Paths are arrays, so a key holding a dot ("permissions.deny") never matches a row; such a key
//   prints JSON-quoted in brackets.
// - JSON only: comments, a BOM, a trailing comma, a duplicate key at any depth (JSON.parse keeps the
//   last one silently), a top level that is not an object, a missing or unreadable file, a usage
//   error and a crash all exit 1. A file added or removed exits 1 (a new file may replace another).
//   So does a file over 256 KiB (Claude Code skips settings over 2 MiB, dropping every deny).
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// The forms the template and W52 use. The edge characters exclude parens, so "Bash(()" is unknown.
const RULE = /^(Bash|Read|Edit|Write)\([^\s()](?:[^()\n\r\t]*[^\s()])?\)$/;
const DOMAIN = /^(\*\.)?([a-z0-9-]+\.)+[a-z]{2,}$/;
// G40 Q2 (the owner: yes, G43 B, 2026-12-02): a deny or ask aimed at the review tools ("do not
// read the rules file") could switch a check off quietly, so it needs the owner's review. A closed
// list, matched anywhere in the entry, any case: the agents and commands folders, docs/agents.md
// and .agent-runs (agent), tools/, CLAUDE.md and every .claude or claude/ folder, the actions
// files, the process check. Known limit: a pattern reaching them without naming them
// (Read(**/*.md)) still tightens.
const REVIEWED = ['agent', 'command', 'tool', 'claude', 'action', 'process-check'];
const reviewed = (e) => REVIEWED.some((w) => e.toLowerCase().includes(w));
const key = (p) => JSON.stringify(p);

// add: an added entry tightens when it matches the grammar; a removed one loosens.
// del: a removed entry tightens; an added one loosens. gone: what a removed key reads as.
// tight: the one value a boolean tightens to. never: any change exits 1.
const TABLE = [
  [['permissions', 'deny'], { add: RULE }], // claude-setup.md: "A deny beats any allow"; sure
  [['permissions', 'ask'], { add: RULE }], // deny, then ask, then allow; sure
  [['permissions', 'allow'], { del: true, gone: 'tightens' }], // sure
  [['permissions', 'defaultMode'], { never: true }], // spec
  [['sandbox', 'enabled'], { never: true }], // may switch on autoAllowBashIfSandboxed: unverified
  [['sandbox', 'excludedCommands'], { never: true }], // same: unverified
  [['sandbox', 'failIfUnavailable'], { tight: true }], // sandbox.md "no silent fallback"
  [['sandbox', 'allowUnsandboxedCommands'], { tight: false }], // sandbox.md; default true; sure
  [['sandbox', 'network', 'allowedDomains'], { del: true, keepOne: true, gone: 'unknown' }],
  [['sandbox', 'network', 'deniedDomains'], { add: DOMAIN }], // template, sandbox.md
  [['sandbox', 'filesystem', 'allowWrite'], { del: true, gone: 'unknown' }], // template, sandbox.md
  [['hooks'], { never: true }], // push-setup.md: "a new hook is not tightening"
];
const ROWS = new Map(TABLE.map(([p, r]) => [key(p), r]));
const PREFIXES = new Set(TABLE.flatMap(([p]) => p.slice(0, -1).map((_, i) => key(p.slice(0, i + 1)))));

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const own = (v, k) => (isObj(v) && Object.hasOwn(v, k) ? v[k] : undefined);
// Stable text of a value, object keys sorted; '' for an absent value.
const canon = (v) => (v === undefined ? '' : JSON.stringify(v, (_, x) => (isObj(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x)));
const opOf = (o, n) => (o === undefined ? 'added' : n === undefined ? 'removed' : 'changed');
const entryOf = (o, n) => (o === undefined ? canon(n) : n === undefined ? canon(o) : `${canon(o)} -> ${canon(n)}`);

function judge(row, o, n, path, out) {
  const put = (kind, op, entry) => out.push({ kind, path, op, entry });
  if (canon(o) === canon(n)) return;
  if (row.never) return put('unknown', opOf(o, n), entryOf(o, n));
  if ('tight' in row) {
    const kind = o !== undefined && typeof o !== 'boolean' ? 'unknown' : n === row.tight ? 'tightens' : typeof n === 'boolean' || n === undefined ? 'loosens' : 'unknown';
    return put(kind, opOf(o, n), entryOf(o, n));
  }
  if ((o !== undefined && !Array.isArray(o)) || (n !== undefined && !Array.isArray(n))) return put('unknown', opOf(o, n), entryOf(o, n));
  const os = new Map((o ?? []).map((e) => [canon(e), e]));
  const ns = new Map((n ?? []).map((e) => [canon(e), e]));
  for (const [k, e] of ns) {
    if (os.has(k)) continue;
    const kind = typeof e !== 'string' ? 'unknown' : row.add ? (row.add.test(e) && !(row.add === RULE && reviewed(e)) ? 'tightens' : 'unknown') : 'loosens';
    put(kind, 'added', k);
  }
  for (const [k, e] of os) if (!ns.has(k)) put(typeof e !== 'string' ? 'unknown' : row.add ? 'loosens' : 'tightens', 'removed', k);
  if (n === undefined && row.gone === 'unknown') put('unknown', 'removed', '(key)');
  if (row.keepOne && n?.length === 0) put('unknown', 'emptied', '');
}

function walk(o, n, path, out) {
  const row = ROWS.get(key(path));
  if (row) return judge(row, o, n, path, out);
  const prefix = PREFIXES.has(key(path)) && (isObj(o) || o === undefined) && (isObj(n) || n === undefined);
  if ((isObj(o) && isObj(n)) || prefix) {
    for (const k of new Set([...Object.keys(o ?? {}), ...Object.keys(n ?? {})])) walk(own(o, k), own(n, k), [...path, k], out);
    return;
  }
  if (canon(o) !== canon(n)) out.push({ kind: 'unknown', path, op: opOf(o, n), entry: entryOf(o, n) }); // not in the table
}

// The first key repeated inside one object, compared after unescaping; null when none. Runs on
// text JSON.parse has accepted, so strings and brackets are well formed.
function dupKey(text) {
  const stack = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i], top = stack[stack.length - 1];
    if (c === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      if (top?.keys && top.wantKey) {
        const k = JSON.parse(text.slice(i, j + 1));
        if (top.keys.has(k)) return k;
        top.keys.add(k);
        top.wantKey = false;
      }
      i = j;
    } else if (c === '{') stack.push({ keys: new Set(), wantKey: true });
    else if (c === '[') stack.push({});
    else if (c === '}' || c === ']') stack.pop();
    else if (c === ',' && top?.keys) top.wantKey = true;
  }
  return null;
}

function parse(text, side) {
  if (Buffer.byteLength(text) > 256 * 1024) throw new Error(`${side}: over 256 KiB`);
  if (text.charCodeAt(0) === 0xfeff) throw new Error(`${side}: starts with a BOM`);
  let v;
  try { v = JSON.parse(text); } catch (e) { throw new Error(`${side}: not JSON: ${e.message}`); }
  if (!isObj(v)) throw new Error(`${side}: the top level is not an object`);
  const d = dupKey(text);
  if (d !== null) throw new Error(`${side}: duplicate key ${JSON.stringify(d)}`);
  return v;
}

const show = (path) => (path.length ? path.map((s, i) => (/^[A-Za-z_$][\w$]*$/.test(s) ? (i ? '.' : '') + s : `[${JSON.stringify(s)}]`)).join('') : 'file');

// oldText / newText: the file's text, or null for `none`. Returns { code, text }; code 0 only from
// the verdict below.
export function compare(oldText, newText) {
  try {
    if (oldText === null && newText === null) throw new Error('both sides are none');
    const o = oldText === null ? undefined : parse(oldText, 'old');
    const n = newText === null ? undefined : parse(newText, 'new');
    const out = [];
    if (o === undefined || n === undefined) out.push({ kind: 'unknown', path: [], op: opOf(o, n), entry: '' }); // a file added or removed
    else walk(o, n, [], out);
    const lines = out.map((d) => `${d.kind} ${show(d.path)} ${d.op}${d.entry ? ` ${d.entry}` : ''}`);
    const bad = out.filter((d) => d.kind !== 'tightens').length;
    const verdict = !out.length ? 'no setting changed' : bad ? `not tighten-only, ${bad} lines` : `only tightens, ${out.length} changes`;
    return { code: bad ? 1 : 0, text: [...lines, `settings-tighten: ${verdict}`].join('\n') };
  } catch (e) {
    return { code: 1, text: `settings-tighten: error: ${e.message}` };
  }
}

function main(argv) {
  process.exitCode = 1;
  const usage = () => console.error('usage: node tools/settings-tighten.mjs --old <file|none> --new <file|none> (not both none)');
  const a = new Map();
  for (let i = 0; i < argv.length; i += 2) {
    if (!['--old', '--new'].includes(argv[i]) || a.has(argv[i]) || argv[i + 1] === undefined) return usage();
    a.set(argv[i], argv[i + 1]);
  }
  if (a.size !== 2 || (a.get('--old') === 'none' && a.get('--new') === 'none')) return usage();
  let r;
  try {
    const read = (p) => (p === 'none' ? null : readFileSync(p, 'utf8'));
    r = compare(read(a.get('--old')), read(a.get('--new')));
  } catch (e) {
    r = { code: 1, text: `settings-tighten: error: ${e.message}` };
  }
  console.log(r.text);
  if (r.code === 0) process.exitCode = 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
