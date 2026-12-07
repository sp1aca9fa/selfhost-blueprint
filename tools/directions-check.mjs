#!/usr/bin/env node
// Every-app directions check (W100): each project's profile answers every direction in the
// blueprint's docs/directions.md. Read-only, no dependencies.
//
//   node tools/directions-check.mjs [--root <folder>] [<project folder>...]
//
// - Directions: the `| EA<n> |` rows of docs/directions.md beside this tool.
// - Projects: the folders named, else every `<root>/*/docs/agents.md` (root: this repo's parent);
//   a folder with no profile is not a /build project and is not listed.
// - A project answers in its docs/agents.md, section "## Directions", lines `- EA<n>: <answer>`:
//   `adopted` (optionally followed by text), `not applicable: <reason>`, `departs: <reference>`.
//   An empty reason or reference, a placeholder (`<...>`), any other answer, a missing or doubled id,
//   or a missing section is a failure.
// - Prints one line per failure and a summary; exit 1 when any project fails, 2 on a usage error.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

export function directionIds(text) {
  const ids = [];
  for (const m of text.matchAll(/^\| *(EA\d+) *\|/gm)) ids.push(m[1]);
  return ids;
}

export function section(text) {
  const lines = text.split('\n');
  const start = lines.findIndex(l => /^## Directions\s*$/.test(l));
  if (start < 0) return null;
  const out = [];
  for (const l of lines.slice(start + 1)) {
    if (/^## /.test(l)) break;
    out.push(l);
  }
  return out;
}

export function check(directionsText, profileText) {
  const ids = directionIds(directionsText);
  const lines = section(profileText);
  if (lines === null) return ['no "## Directions" section'];
  const problems = [];
  const seen = new Map();
  for (const l of lines) {
    const m = l.match(/^- *(EA\d+) *: *(.*)$/);
    if (!m) continue;
    const [, id, answerRaw] = m;
    const answer = answerRaw.trim();
    if (seen.has(id)) { problems.push(`${id}: answered twice`); continue; }
    seen.set(id, answer);
    if (!ids.includes(id)) { problems.push(`${id}: not a direction`); continue; }
    if (/^<[^<>]*>$|: *<[^<>]*>$/.test(answer)) { problems.push(`${id}: placeholder left`); continue; }
    if (/^adopted(\s|$)/.test(answer)) continue;
    const na = answer.match(/^not applicable *: *(.*)$/);
    if (na) { if (!na[1].trim()) problems.push(`${id}: not applicable without a reason`); continue; }
    const dep = answer.match(/^departs *: *(.*)$/);
    if (dep) { if (!dep[1].trim()) problems.push(`${id}: departs without a decisions-log reference`); continue; }
    problems.push(`${id}: answer must be adopted, not applicable: <reason> or departs: <reference>`);
  }
  for (const id of ids) if (!seen.has(id)) problems.push(`${id}: unanswered`);
  return problems;
}

function main(argv) {
  let root = path.resolve(here, '..', '..');
  const projects = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root') { root = argv[++i]; if (!root) { console.error('directions-check: --root needs a folder'); return 2; } }
    else if (argv[i].startsWith('-')) { console.error(`directions-check: unknown option ${argv[i]}`); return 2; }
    else projects.push(argv[i]);
  }
  const directionsText = fs.readFileSync(path.join(here, '..', 'docs', 'directions.md'), 'utf8');
  if (directionIds(directionsText).length === 0) { console.error('directions-check: no directions found'); return 2; }
  let list = projects;
  if (list.length === 0) {
    list = fs.readdirSync(root, { withFileTypes: true })
      .filter(d => d.isDirectory() && fs.existsSync(path.join(root, d.name, 'docs', 'agents.md')))
      .map(d => path.join(root, d.name)).sort();
  }
  let failed = 0;
  for (const p of list) {
    const name = path.basename(path.resolve(p));
    const f = path.join(p, 'docs', 'agents.md');
    if (!fs.existsSync(f)) { console.log(`${name}: no docs/agents.md`); failed++; continue; }
    const problems = check(directionsText, fs.readFileSync(f, 'utf8'));
    for (const pr of problems) console.log(`${name}: ${pr}`);
    if (problems.length) failed++;
  }
  console.log(`directions-check: ${list.length} project(s), ${failed} failing`);
  return failed ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
