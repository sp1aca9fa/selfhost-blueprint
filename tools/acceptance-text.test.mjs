// The acceptance texts agree on the line forms the seed guard rests on (W25). Each form is printed
// by one file and checked by another: a form changed in one place only would make a guarded run
// read as unguarded, or worse, an unguarded one as guarded. Drafts are tested before they land:
// `SHIP_MD=<build.md> AGENTS_DIR=<agents> ACCEPTANCE_MD=<acceptance.md> SETUP_MD=<claude-setup.md>
// node --test tools/acceptance-text.test.mjs`.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = (rel) => fileURLToPath(new URL(rel, import.meta.url));
const SHIP_MD = process.env.SHIP_MD ?? here('../claude/commands/build.md');
const AGENTS_DIR = process.env.AGENTS_DIR ?? here('../claude/agents');
const ACCEPTANCE_MD = process.env.ACCEPTANCE_MD ?? here('../templates/docs/acceptance.md');
const SETUP_MD = process.env.SETUP_MD ?? here('../docs/claude-setup.md');
const LAUNCH = here('../templates/e2e/launch.mjs');
const VERDICT = here('../templates/e2e/verdict.mjs');

// Markdown wraps lines: compare with runs of white space as one space.
const flat = (path) => readFileSync(path, 'utf8').replace(/\s+/g, ' ');
const files = () => ({
  acceptance: flat(ACCEPTANCE_MD),
  tester: flat(join(AGENTS_DIR, 'acceptance-tester.md')),
  build: flat(SHIP_MD),
  launch: flat(LAUNCH),
  verdict: flat(VERDICT),
});

function between(text, start, end, what) {
  const i = text.indexOf(start);
  assert.ok(i >= 0, `${what}: "${start}" not found (moved? find it again here)`);
  const j = text.indexOf(end, i + start.length);
  assert.ok(j > i, `${what}: "${end}" not found after "${start}"`);
  return text.slice(i, j);
}
const step6 = (build) => between(build, ' 6. Review: ', ' 7. Triage: ', 'build.md step 6');
const step7 = (build) => between(build, ' 7. Triage: ', ' 8. ', 'build.md step 7');
const step9 = (build) => between(build, ' 9. Log: ', ' 10. ', 'build.md step 9');
const section7 = (build) => between(build, '## 7. Setup review', '## 8. ', 'build.md section 7');

test('T1: each line form is written the same in every file that prints or checks it', () => {
  const f = files();
  const forms = [
    // [form, files that must hold it exactly]
    ['`seed guard: passed <N> of <N>; exit 0`', ['tester']],
    ['`seed guard: passed <N> of <N>`', ['build']],
    ['`e2e target: seed run <id>; outbound: off`', ['acceptance', 'tester']],
    ['`seed run: <id>; outbound: off`', ['acceptance']],
    ['`e2e verdict: ok`', ['acceptance', 'tester', 'build']],
    ['e2e verdict: ok (', ['verdict']],
    ['`refused:', ['acceptance', 'tester']],
    ['`not run:`', ['tester']],
    ['`refused: ', ['launch']],
    ['`not run: ', ['launch']],
    ['`--expect`', ['build']],
    ['/e2e-target` answers', ['acceptance']],
  ];
  for (const [form, where] of forms) {
    for (const name of where) assert.ok(f[name].includes(form), `${name} lacks ${form}`);
  }
  // The guard line names a count, and the acceptance file states the same count in both places.
  const line = /`seed guard: passed <k> of (\d+)`/.exec(f.acceptance);
  assert.ok(line, 'acceptance.md: the guard line form `seed guard: passed <k> of <N>` is missing');
  assert.ok(f.acceptance.includes(`The ${line[1]} cases:`), `acceptance.md: "The ${line[1]} cases:" is missing`);
  assert.match(f.acceptance, /valid only with exit 0/, 'acceptance.md: the guard line must count only with exit 0');
  // The launcher's verdict and refusal forms are the ones the texts name.
  assert.ok(f.launch.includes("'e2e run in progress'"), 'launch.mjs: busy line changed');
  assert.ok(f.launch.includes("refuse('network reachable (run inside the sandbox)')"), 'launch.mjs: network refusal changed');
  assert.ok(f.verdict.includes('e2e verdict: FAIL '), 'verdict.mjs: FAIL form changed');
  assert.ok(f.build.includes('`acceptance: seed not guarded`'), 'build.md: not-guarded log line changed');
});

test('T2: the acceptance template is ready: no "Not ready" in it or the texts that pointed at it', () => {
  const docs = [ACCEPTANCE_MD, here('../templates/docs/agents.md'), here('../docs/new-project.md')];
  for (const path of docs) assert.doesNotMatch(flat(path), /Not ready/, path);
});

test('T3: escapes.csv has fixed_by, step 9 writes it and section 7 matches on it', () => {
  const setup = flat(SETUP_MD);
  assert.ok(setup.includes('`date,found_by,task,fixed_by,stage,what,severe,page`'), 'claude-setup.md: escapes header');
  assert.match(setup, /`fixed_by`: the slug of the task appending the line/);
  const build = flat(SHIP_MD);
  assert.match(step9(build), /slug as `fixed_by`, skipping a bug whose `fixed_by` and `what` are already there/);
  assert.match(section7(build), /a row's `slug` and `escape_of` against a line's `fixed_by` and `task`/);
});

test('T4: section 7 counts refused, not run and not guarded acceptance outcomes', () => {
  const s7 = section7(flat(SHIP_MD));
  assert.match(
    s7,
    /last 5 tasks whose `log\.md` has an `acceptance:` line other than `none` or `no user tasks`, 2 or more refused, not run or not guarded: a fix task/,
  );
  const s6 = step6(flat(SHIP_MD));
  assert.match(s6, /Refused, not run or not guarded: all user tasks on the not-tested list and an open issue/);
});

test('T5: step 6 no longer seeds, starts the dev command or checks ports; step 7 restarts nothing', () => {
  const build = flat(SHIP_MD);
  const s6 = step6(build);
  for (const gone of ['ss -ltnp', '__e2e', 'in the background', 'free port', 'restart', '`seed run:`']) {
    assert.ok(!s6.includes(gone), `step 6 still has "${gone}"`);
  }
  assert.match(s6, /never seeds or starts the dev command itself/);
  assert.ok(!step7(build).includes('dev command restarted'), 'step 7 still restarts the dev command');
  assert.match(step7(build), /E2E command runs once with `--expect` the moved files, counting only with `e2e verdict: ok`/);
});

test('T6: the tester refuses on the run output and the guard line, never skips, and counts only ok', () => {
  const tester = files().tester;
  assert.match(tester, /2\. Not the seeded database: a run's output has a line starting `refused:`/);
  assert.match(tester, /3\. The seed is not guarded: the prompt has no `seed guard: passed <N> of <N>; exit 0` line/);
  assert.match(tester, /`done` only when that run's last line is `e2e verdict: ok`/);
  assert.match(tester, /mark a test `skip`, `fixme`, `fail` or `only`/);
  assert.doesNotMatch(tester, /running dev app|__e2e|seed run:`/);
  const acc = files().acceptance;
  // C6: the secret-name pattern covers the challenger's names, in any case.
  assert.ok(acc.includes('`KEY|TOKEN|SECRET|PASS|CREDENTIAL|AUTH|DSN|WEBHOOK` (any case)'), 'secret-name pattern');
  // C7, C3, C4: the seed reads nothing outside the repo; HOME unset refuses; one open call site.
  assert.match(acc, /reads no file outside the repo/);
  assert.match(acc, /refuses when `HOME` is unset/);
  assert.match(acc, /The driver's open call is only in the factory/);
  // Both CHECKS lists run the launcher's tests.
  assert.ok(flat(SHIP_MD).includes('`$B/templates/e2e/*.test.mjs`'), 'build.md CHECKS');
  assert.ok(flat(SETUP_MD).includes('`templates/e2e/*.test.mjs`'), 'claude-setup.md CHECKS');
});
