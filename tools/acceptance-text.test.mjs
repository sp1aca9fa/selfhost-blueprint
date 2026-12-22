// The acceptance texts agree on the line forms the seed guard rests on (W25). Each form is printed
// by one file and checked by another: a form changed in one place only would make a guarded run
// read as unguarded, or worse, an unguarded one as guarded. Drafts are tested before they land:
// `SHIP_MD=<build.md, its build-parts/ beside it> AGENTS_DIR=<agents> ACCEPTANCE_MD=<acceptance.md> SETUP_MD=<claude-setup.md>
// SANDBOX_MD=<sandbox.md> node --test tools/acceptance-text.test.mjs`.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = (rel) => fileURLToPath(new URL(rel, import.meta.url));
const SHIP_MD = process.env.SHIP_MD ?? here('../claude/commands/build.md');
const AGENTS_DIR = process.env.AGENTS_DIR ?? here('../claude/agents');
const ACCEPTANCE_MD = process.env.ACCEPTANCE_MD ?? here('../templates/docs/acceptance.md');
const SETUP_MD = process.env.SETUP_MD ?? here('../docs/claude-setup.md');
const SANDBOX_MD = process.env.SANDBOX_MD ?? here('../docs/sandbox.md');
const LAUNCH = here('../templates/e2e/launch.mjs');
const VERDICT = here('../templates/e2e/verdict.mjs');

// Markdown wraps lines: compare with runs of white space as one space.
const flat = (path) => readFileSync(path, 'utf8').replace(/\s+/g, ' ');
// build.md keeps sections 2 and 7-10 and the worktree carry in build-parts/ beside it (W104): read
// the core, then each part in section order, as one text.
const parts = (path) => readdirSync(join(dirname(path), 'build-parts')).filter((f) => f.endsWith('.txt'))
  .sort((a, b) => parseInt(a, 10) - parseInt(b, 10) || a.localeCompare(b)).map((f) => join(dirname(path), 'build-parts', f));
const flatBuild = (path) => [path, ...parts(path)].map((f) => readFileSync(f, 'utf8')).join('\n').replace(/\s+/g, ' ');
const files = () => ({
  acceptance: flat(ACCEPTANCE_MD),
  tester: flat(join(AGENTS_DIR, 'acceptance-tester.md')),
  build: flatBuild(SHIP_MD),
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
const step5 = (build) => between(build, ' 5. Gates: ', ' 6. Review: ', 'build.md step 5');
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
    ['`refused: not the e2e target: <why>`', ['acceptance']],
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
  // The sandbox check's reasons (all three must hold before anything runs).
  for (const why of ["'not in the sandbox (SANDBOX_RUNTIME is not 1)'", '`network interface ${name} (run inside the sandbox)`', "'network reachable (run inside the sandbox)'"]) {
    assert.ok(f.launch.includes(why), `launch.mjs: sandbox reason ${why} changed`);
  }
  // run()'s default check is the real one, fed only the caller's environment (B5): no injected
  // interfaces or probe outside the tests.
  assert.ok(f.launch.includes('sandbox = (env) => outsideSandbox({ env })'), "launch.mjs: run()'s default sandbox check changed");
  // Every refusal form the acceptance file names starts with a prefix the tester matches (B2): a
  // form outside them would pass under Playwright's prefixes unseen.
  const prefixes = ['`refused: not the e2e`', '`refused: e2e seed database`'];
  for (const p of prefixes) assert.ok(f.tester.includes(p), `tester lacks ${p}`);
  const named = [...f.acceptance.matchAll(/`(refused: [^`]*)`/g)].map((m) => m[1]);
  assert.ok(named.length >= 4, `acceptance.md names ${named.length} refusal forms`);
  for (const form of named) {
    assert.ok(form.startsWith('refused: not the e2e') || form.startsWith('refused: e2e seed database'), `acceptance.md: ${form}`);
  }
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
  const build = flatBuild(SHIP_MD);
  assert.match(step9(build), /slug as `fixed_by`, skipping a bug whose `fixed_by` and `what` are already there/);
  assert.match(section7(build), /a row's `slug` and `escape_of` against a line's `fixed_by` and `task`/);
});

test('T4: section 7 counts refused, not run and not guarded acceptance outcomes', () => {
  const s7 = section7(flatBuild(SHIP_MD));
  assert.match(
    s7,
    /last 5 tasks whose `log\.md` has an `acceptance:` line other than `none` or `no user tasks`, 2 or more refused, not run or not guarded: a fix task/,
  );
  const s6 = step6(flatBuild(SHIP_MD));
  assert.match(s6, /Refused, not run or not guarded: all user tasks on the not-tested list and an open issue/);
});

test('T5: step 6 no longer seeds, starts the dev command or checks ports; step 7 restarts nothing', () => {
  const build = flatBuild(SHIP_MD);
  const s6 = step6(build);
  for (const gone of ['ss -ltnp', '__e2e', 'in the background', 'free port', 'restart', '`seed run:`']) {
    assert.ok(!s6.includes(gone), `step 6 still has "${gone}"`);
  }
  assert.match(s6, /never seeds or starts the dev command itself/);
  assert.ok(!step7(build).includes('dev command restarted'), 'step 7 still restarts the dev command');
  assert.match(step7(build), /E2E command runs once \(its `--expect` glob covers the moved files\), counting only with `e2e verdict: ok`/);
});

test('T6: the tester refuses on the run output and the guard line, never skips, and counts only ok', () => {
  const tester = files().tester;
  // The launcher's refusal starts its line; under Playwright the app's follows terminal codes and
  // `Error:` or `[WebServer]`, so those are matched inside a line, by the guard's own prefixes only
  // (app text such as "Symbols refused: 2" must not read as a refusal).
  assert.match(
    tester,
    /2\. Not the seeded database: a run's output has a line starting `refused:` \(the launcher's\), or a line containing `refused: not the e2e` or `refused: e2e seed database`/,
  );
  assert.doesNotMatch(tester, /a line containing `refused:`/);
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
  assert.match(flatBuild(SHIP_MD), /`(\$B\/)?templates\/e2e\/\*\.test\.mjs`/, 'build.md CHECKS');
  assert.ok(flat(SETUP_MD).includes('`templates/e2e/*.test.mjs`'), 'claude-setup.md CHECKS');
});

test('T7: the crawler gate is a spec the E2E command runs, never a separate browser outside the sandbox', () => {
  const f = files();
  assert.ok(
    f.acceptance.includes('Crawler gate: <yes: <e2e/acceptance/crawl.spec.ts>, a spec in the E2E folder run by the E2E command:'),
    'acceptance.md: the crawler line must name its spec in the E2E folder',
  );
  const s5 = step5(f.build);
  assert.ok(s5.includes('its E2E command (the crawler gate is one of its specs)'), 'build.md step 5: crawler gate inside the E2E command');
  assert.doesNotMatch(s5, /E2E command and crawler gate/, 'build.md step 5 runs a separate crawler gate');
  assert.ok(
    flat(SANDBOX_MD).includes('Never an e2e command (`docs/acceptance.md`; the e2e dev command included, never started by hand)'),
    'sandbox.md: the e2e dev command is never excluded',
  );
});

test('T8: steps 5-7 compare the launcher copies with the blueprint before each e2e run', () => {
  const f = files();
  const cmp = "`cmp` finds the project's `e2e/launch.mjs` and `e2e/verdict.mjs` equal to `$B/templates/e2e/`'s";
  const s5 = step5(f.build);
  assert.ok(s5.includes(`its E2E command (the crawler gate is one of its specs), run only once ${cmp}`), 'build.md step 5: the E2E command runs only after the cmp');
  assert.ok(s5.includes('(a difference fails the gate: `e2e: launcher differs from the blueprint`)'), 'build.md step 5: a difference fails the gate');
  const s6 = step6(f.build);
  const again = s6.indexOf("first repeats step 5's `cmp`");
  assert.ok(again >= 0, 'build.md step 6: the cmp before the guard test is missing');
  assert.ok(s6.includes('`acceptance: not run (launcher differs from the blueprint)`'), 'build.md step 6: the drift log line');
  assert.ok(again < s6.indexOf('seed guard test alone'), 'build.md step 6: cmp comes before the guard test');
  assert.ok(step7(f.build).includes("after step 5's `cmp` again, the E2E command runs once"), 'build.md step 7: cmp before the E2E run');
  assert.ok(f.acceptance.includes('copies kept identical (`/build` steps 5-7 compare them)'), 'acceptance.md: copies kept identical');
});
