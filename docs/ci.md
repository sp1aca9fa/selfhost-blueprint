# CI

Every project has a GitHub Actions workflow (`templates/.github/workflows/ci.yml`) that runs the
project's full checks and the build on every push and pull request. GitHub runs it for free on
public repos.

## Why

- **A safety net for pushes.** The home server updates itself from every push. CI catches a push
  that breaks the tests or the build even when a local check was skipped or ran in a different
  environment.
- **A clean checkout.** CI sees what a stranger who clones the repo sees: no private submodule,
  no `.env`, no local caches. It proves the public repo stands on its own and that tests use only
  synthetic fixtures.
- **Visible to visitors.** A green check on the repo shows it builds.

## What it runs

`pnpm install --frozen-lockfile`, `pnpm check:all` (typecheck, lint, format check, tests, docs
check, coverage gates the project defines), `pnpm build`. The private submodule is not checked
out; scripts that touch it skip themselves when it is missing. Jobs refuse to run when `CI` is
set, so nothing in CI reaches live sources.

## Rules

- Tests are deterministic: no live network, no real clock races. A flaky test is a bug, fixed
  first (never retried until green, never skipped).
- Never loosen a check to make CI pass; report the failure.
- Claude checks the latest runs at the start of every session
  (`gh run list --workflow CI --branch main --limit 3`) and fixes a red run first, unasked: it holds back the
  server's update, and the owner never has to watch GitHub's emails.
- Separately, a red run of the process workflow (`gh run list --workflow Process --limit 3`) means
  review the open task, also first: the server's update waits until a newer push's process run is
  green ("Process check" below).
- A test never depends on today's date: data at a fixed day with code that reads the clock passes
  for weeks, then fails on every run. Pin the clock in the test. To check a project, run its tests
  with the clock shifted forward by a preload (`NODE_OPTIONS=--require <file>`).
- `vitest run --testTimeout=60000`: CI machines are slower than the owner's, and heavy tests near
  the 5 s default fail at random. The limit only catches a hung test; no test may use it to assert
  speed.
- The server's self-update waits for a green CI run on the new commit before updating
  (`templates/ops/ci-status.sh`, `home-server.md` section 7), so a push that breaks the tests or
  the build never reaches the server:
  - The signal is the commit's check runs (GitHub Actions) from the REST API
    (`/repos/<owner>/<repo>/commits/<sha>/check-runs`), read without a token since the repos are
    public, following up to 3 https redirects (a renamed repo); the older commit status API is not
    used. The owner and repo come from
    `git remote get-url origin` (ssh or https github.com forms; anything else gives `unknown`).
  - One word per commit, over the counted runs (all but the process job, dropped by its exact
    name): `success` (the run named exactly `check` concluded success, and every counted run
    completed, each success, neutral or skipped), `failure` (a completed counted run with any other
    conclusion), `pending` (a counted run not completed yet, or no `check` that concluded success,
    with no time limit: CI not started yet, renamed or removed, or `check` skipped or neutral, so CI
    did not test the commit, which the 24-hour alert then reports),
    `unknown` (curl error, HTTP error or rate limit, unreadable answer, bad sha; also more runs
    than the page of 100 shows, counted before the process job is dropped, unless a visible
    counted run failed). The script never prints the API's answer.
  - Any workflow on any branch can name a job `check`, and GitHub lists it on the commit like
    main's own. So before the script says `success` it asks a second time, for the workflow runs of
    a push to `main` on that commit
    (`/actions/runs?event=push&branch=main&head_sha=<sha>`): the green `check` must belong to such a
    run of `.github/workflows/ci.yml` (same check suite), and that run itself must have ended in
    success (a workflow can post a green check into another run's suite, but as far as we know it
    cannot set that run's result; not tried on GitHub), else the word is `pending`; the second answer failing, unreadable or longer than its
    page is `unknown`. So CI must run on every push to `main`, in a file named `ci.yml`.
  - A running run of any origin still holds the update, and a red one ends it for that commit: the
    server alerts and waits for a newer push, an update by hand, or that red run (whichever branch
    it is from) re-run to green and then `update-failed` deleted (below).
  - `check` is the job id in `ci.yml`. Renaming it holds every update back until the script
    follows; a project with another CI job id changes the script to match.
  - Only `success` updates. `pending` and `unknown` change nothing (the next tick asks again; the
    log notes a status once per commit). When the server has gone 24 hours without updating
    while a gate is not green, admins are told once (its own text), and once more when the wait
    moves from CI to a process check with no run (`missing`) or no answer; it keeps waiting. The
    clock runs from the server's own commit, so daily pushes do not restart it; an update or a
    reported failure does.
    `failure` records the commit like a failed update, at once (nothing changed, so no job lock
    is needed): not asked about again until a newer push, admins told with the step `ci` and its
    own text (the server never left its version).
  - Where the repo runs the process check (`.github/workflows/process.yml` in the server's commit
    or the new one, so a push deleting it is gated too), the same answer gives a second word
    (`ci-status.sh --process <sha>`, the same calls): the runs named exactly `process-check`, green
    only from a run of `process.yml` by a push to `main` that itself ended in success (else `missing`). After CI's
    `success`, only a process `success` (every such run concluded success) updates. `failure` (any
    other conclusion but skipped or neutral) is handled as a CI failure with the step `process`;
    `pending`, `missing` (none, or only skipped or neutral) and `unknown` wait. Their 24-hour alert
    sends a status the alert command already knows (`pending` while the run goes on, else
    `unknown`) with `--gate process`; the log and the state keep the exact word. One word back to
    the two-word call (an older `ci-status.sh`) counts as `unknown`; a repo without the workflow
    makes the one-word call, so an older script still works there.
  - The state is one line, `<here> <target> <status> <since> <told>` (Saku-style templates add
    whether the failure's activity entry was written). An alert no admin channel took (the alert
    command exits 1 when every channel failed; only delivered alerts count for the daily
    de-duplication) is tried again at each check until sent, without a second activity entry;
    the log notes the first try and the first failure only.
  - The update goes to exactly the checked commit (`git merge --ff-only <sha>` after the fetch),
    never a later one that arrived while CI was read.
  - The API is called only while a new, not-failed commit waits: at most 12 calls an hour per app
    at a 5-minute timer, or 24 while the check runs look green and the update still waits (a
    green `check` not confirmed as main's, the process check, a job's lock). GitHub allows 60 an hour per address unauthenticated, shared by
    the apps on one server: two apps waiting like that fit, three read `unknown` for part of the hour.
  - By hand the script prints both statuses as warnings and updates anyway (the owner chose to).
  - `<APP>_UPDATE_REQUIRE_CI=0` (environment or `.env`, read as the app reads `.env`: quotes,
    `#` comments) turns both gates off, for a fork without CI. The private submodule is not gated:
    CI does not check it out.
  - After a passing CI or process-check re-run on a commit that failed (a cancelled or timed-out
    run counts as failed): run `ops/update-server.sh` by hand, or
    delete `~/.local/state/<app>/update-failed`. A commit CI never runs on (`[skip ci]`,
    `paths-ignore`, a disabled workflow) is never installed by the automatic update; the 24-hour
    alert says so.

## Process check

`templates/.github/workflows/process.yml` runs `ops/process-check.mjs` on every push to `main`: do
the pushed commits carry the trailers their changed files require? It catches a forgotten review,
not a false claim. A red run means "review the open task", and the server's automatic update
waits until a newer push's run is green ("How it reaches the server").

Trailers go in the last paragraph of the commit message, before the attribution:

```
Ship-Task: add-export
Ship-Tier: 2
Ship-Reviews: code-reviewer
Co-Authored-By: ...
```

A trailer anywhere else is not read, so it counts as missing; and a line outside that paragraph
that starts `Ship-` or `Doc-`, letters and dashes, and a colon (`^(Ship|Doc)-[A-Za-z-]+[ \t]*:`)
fails the commit at any floor, owner and tier 0 commits included: `<sha> Ship-Task outside the
trailer paragraph` (an indented or `>` quoted line is shown, not meant; a column-0 line inside a
code fence is still flagged: indent it; git's own `(cherry picked from commit <sha>)` line may sit
in the paragraph, as git allows). The check reads a paragraph only when every line is a trailer,
stricter than git, which also reads one that is at least 25% trailers when it holds a
`Signed-off-by` or cherry-pick line; such a mixed paragraph fails here: split it. As in git, blanks
may precede a trailer's colon (`Ship-Tier : 2`); a test compares the reader with
`git interpret-trailers --parse` on generated messages. `Ship-Task` must match `^[a-z0-9-]+$`, and
it is public once pushed: the same no-private-names rule as a commit subject.
`Ship-Reviews` lists names separated by commas or spaces. `Ship-From` names what started the task,
and since it is public it must be an item id (`^[A-Z]{1,2}-?[0-9]+$`, `C41`), a global item's id
as `global <id>` (`global A39`, an item of the blueprint's global index), `request YYYY-MM-DD` or
`escape <slug>`, else `bad Ship-From` on any commit; it is not required. A repeated trailer
fails. A project that takes this version finds its past such commits listed unclaimed by its next
`--audit`: review each into `process-reviewed.txt`.

### The rules

- **Floor by path**, from each commit's changed files, counted as `/build` section 1 counts them
  (commits only, never the working tree): `git diff-tree -r --no-renames --root
  --ignore-submodules=none`, so a move counts its old path as deleted and its new one as added. A
  submodule bump counts the submodule's own changed files, each prefixed with its path
  (`private/core/x.ts`); a new submodule's files are added, a removed one's deleted. Floor 2: a file
  is named exactly by a `tier2` entry (no `*`, `?` or trailing `/`), matches a `tier2` pattern and
  no `tier0` pattern, or is added and matches `tier2New`. Floor 0: every file matches `tier0`.
  Otherwise floor 1.
- **A submodule whose files cannot be read fails**: `submodule not fetched: <path>` when no repo
  holds it or git refuses to open it (`safe.directory`), `submodule ids not found: <path>` when one
  does without the commits. By hand, check it out and run again. Only in CI does a path listed in
  `notFetched` and not fetched pass, with a notice; ids not found still fail. `not fetched N` counts
  every submodule not read, listed or not. A submodule inside a submodule is not read: it counts as
  not fetched, at its full path, so by hand its bump always fails, checked out or not, and its files
  are checked by hand. No project has one; reading nested ones waits until one does.
- **Each commit with floor 1 or more** needs `Ship-Task` and a `Ship-Tier` at or above the floor. A
  lower claim needs `Ship-Tier-Why: <reason>` and prints a notice: paths cannot see a comment-only
  change or a rename, which are Tier 0.
- **Each task in the range:** its highest tier decides the reviewers (`reviews` in the config), and
  its last commit in the range must list them all in `Ship-Reviews`. Chunk commits omit the line. If
  there is nothing left to fix, an `--allow-empty` commit closes the task.
- **A task still open at the end of a push fails.** That is the case worth flagging: the server took
  code before its review. The fix is to run the missing review and commit under the same slug. No
  history rewrite, and the next push's range is judged on its own, so a mistake is red once.
- **A commit with no `Ship-Task` has no task to close**, and only a history rewrite could add one.
  So: look at it, then add its sha to `process-reviewed.txt` in the private ledger folder. `--audit`
  keeps listing it as `unclaimed`; what stays open is `unreviewed`, the commits not in that file.
- **A push that changes the config is judged by both versions**, the one before the push and the one
  it brings, and fails if either fails. So emptying a reviewer list, or moving a trust path to
  `tier0`, cannot pass in the same push. Failures only the old rules find say `(by the config before
  this push)`, and the next push starts from the new rules, so this too is red once. A config before
  the push that cannot be read fails the run.

Why this shape: per commit would force chunk commits to lie, or a review before each commit. "Last
commit of the push" would let a reviewed task cover an unreviewed one pushed with it.

| Case | Treatment |
|---|---|
| Older than the check | Not checked. The boundary is the oldest commit that added `ops/process-check.json`, itself excluded, so re-adding it cannot move the start forward. |
| No config at `after` | No workflow there either: pass. Workflow still there: fail. |
| Merge commit | Not checked and counted; its parents are checked. Limit: conflict edits inside a merge are unseen. |
| Submodule bump | Judged by the files it changed inside. In CI, listed in `notFetched` and not fetched: no trailers needed (`exempt (gitlink)`), any present are checked. A mixed commit is judged on its other files. |
| Tier 0 by path | No trailers needed: docs and tests, including tests on trust paths, except a file a `tier2` entry names exactly (deleting a gate's own test, or editing `CLAUDE.md` or the rules file it names, is never Tier 0); a `Ship-`/`Doc-` line outside the trailer paragraph or a bad `Ship-From` still fails. |
| Owner commit | No automatic exemption. `Ship-Owner: <why>` passes with a notice and joins no task (a `Ship-`/`Doc-` line outside the trailer paragraph or a bad `Ship-From` still fails). Otherwise a red run, and the next session reviews the change. An absent attribution line is not the signal: if the harness ever stopped adding it, every commit would pass silently. |
| Revert | No exemption: it is a change like any other. |
| `before` is zeros | Checks boundary..after: the first push of a repo. No earlier config. |
| `before` not found or not an ancestor (a force push) | Fail, `range unknown`. Never a silent pass. |
| A shallow clone | Fail, `range unknown`: its boundary would be wrong. The workflow uses `fetch-depth: 0`. |

Every run prints what it counted, for example `pass: checked 2, older 0, exempt 1 (gitlink), exempt
0 (tier 0), owner 0, merges 0 not checked, not fetched 1`, so a check that read an empty range shows
it. It prints shas, fixed texts, validated slugs and trailer keys, config names and plain paths
(others read `(path not shown)`), never commit text, a `Ship-From` value or a `notFetched` reason.

### By hand

- `node ops/process-check.mjs origin/main` at the end of a task, so CI is only the backstop.
- `node ops/process-check.mjs --audit --reviewed <ledger folder>/process-reviewed.txt` (not in the
  workflow, no CI effect) reads boundary..HEAD and prints tasks never closed, the commits that fail a
  rule with no task to close (`unclaimed 2: <sha> <sha>`), those not in the file (`unreviewed 1:
  <sha>`), and counts: `audit: tasks 12, open 1, unclaimed 2, unreviewed 1, why 3, owner 1, not
  fetched 0`. A task that closed in a later push is not open. An unclaimed commit stays listed, since
  it cannot be closed without a history rewrite. The setup review reads it, because a task closed in
  no push, or a commit with no trailers, is otherwise flagged by nothing after its one red run. A
  project whose `notFetched` submodule holds a trust path (a prefixed `tier2` pattern, such as the
  template's `private/ops/claude-rules.md`) also runs it at the start of every session, with the
  submodule checked out: CI passes every bump of it with the notice, so only a run by hand judges
  those files.
- `process-reviewed.txt` holds one sha per line, any length from 7. A session adds a sha only after
  looking at that commit. Only `unreviewed` above 0 is open. A missing file lists nothing, so every
  unclaimed commit counts; a line that is not a sha fails the audit. It is a list of shas rather than
  a count because a count cannot tell a new commit from an old one that stopped failing, and a config
  change can move commits both ways: tightening one makes a properly reviewed task read unclaimed,
  and that commit gets looked at too.

### The config

`ops/process-check.json` holds `tier2`, `tier2New`, `tier0`, `reviews`, `profileBullets` and, when
needed, `notFetched`. Patterns are anchored at the repo root: `*` and `?` stay inside one folder, a
`**` segment spans folders, and a trailing `/` means everything under that folder. Other glob syntax
is refused, since it would silently match nothing. A config the script cannot use fails the run.

`notFetched` maps each submodule path CI cannot fetch to the reason (exact paths, never patterns).
It is honored only in CI (`GITHUB_ACTIONS=true`): by hand, where the submodule can be checked out, a
listed path not read fails like any other. A trust path inside a submodule goes in `tier2` with its
prefix (`private/core/`): it is enforced where the submodule is checked out, by hand or in `/build`
step 8, and in CI it is the notice. The submodule's notes, written every session, go in `tier0` by
kind (`private/ops/*.csv`, `private/ops/process-reviewed.txt`, `private/ops/actions/`,
`private/ops/drills/`), or every pointer commit would need trailers. Never a folder that holds
scripts (`private/ops/` itself): a `tier0` pattern hides any script under it. A project already
running the check pushes these entries, with its own submodule path, and the `docs/agents.md`
trust-territory bullet naming the prefixed `tier2` patterns, in the same push, before the new
script: the script first would make every push with a bump red. Its first `--audit` then lists the
past pointer commits: review each into `process-reviewed.txt`.

It must agree with the trust-territory Paths list in `docs/agents.md`, and a test in the process job
checks both ways. Each bullet, whitespace normalized, needs a `profileBullets` entry with its
`patterns`, a `reason` (such as a bullet that names a rule, not files), or both. So a bullet with no
backticks is covered and a reworded bullet forces a look. Each `tier2` and `tier2New` pattern must
belong to a bullet, and each pattern a bullet names must be enforced. The template's config matches
the template's placeholder bullets, so filling in the profile means updating the config.

`tier2New` is for paths where only a new file is Tier 2, such as a new page. `tier0` names tests by
their extensions (`**/*.test.ts`, not `**/*.test.*`), so a workflow or a config with `.test.` in its
name stays on its trust path. A test that guards the check or the gates itself
(`ops/process-check.test.mjs`, `ops/ci-status.test.mjs`, `ops/update-server.test.mjs`) is a `tier2`
entry of its own: an exact file beats `tier0`, so deleting it is never Tier 0.

What limits a Claude session is in `tier2` too, under one Paths bullet: `**/.claude/` (everything
under every `.claude/` folder: settings with the sandbox switch and the permission deny list, hooks,
commands, skills, rules and agents, the reviewers' among them, since a project's agent file replaces
the shared one of that name), `**/.mcp.json` (the MCP servers a session starts), `**/CLAUDE.md`,
`**/CLAUDE.local.md` and the rules file they name (`private/ops/claude-rules.md`). Each is matched at
any depth, because a session started in a subfolder of a monorepo loads that folder's own. These
files are never `tier0`, whatever the config says: `process-check.mjs` keeps them out of it by name
(its `SESSION` rule), so `**/*.md` and the test globs cannot make a `.claude/` doc or test, or a
`CLAUDE.md`, Tier 0; with no `tier2` entry for them they still floor at 1, and a test checks both.
The rules file sits in the private submodule: CI passes its bump
with the notice, and the run by hand at the start of every session judges it ("By hand"). Every
rule edit is therefore Tier 2 by path, one review per edit, since each one changes what every later
session may do; a do-not rule edit is still Tier 3 by `/build` trigger b. A project keeps its rules
file at its own submodule path. A project that takes these entries finds its past commits on these
paths, made with no trailers, listed unclaimed by its first `--audit`: review each into
`process-reviewed.txt`.

### How it reaches the server

The server reads the process run apart from CI, as a second gate (the update bullets in "Rules"
above), and only through it: a red run holds the update until a newer push brings a green one,
such as the fix (the missing review, committed under the same slug). It must never make CI's word
red, nor stand in for CI. A separate workflow is not enough for that. `ops/ci-status.sh` reads
every check run of the commit, from every workflow, so a red process run alone would give
`failure`, and a fast green one with CI not created yet would have given `success` for a commit CI
never tested. So the script does two things:

- It drops the check run named exactly `process-check` before the verdict. A run with no name, or any
  other name, still counts, so the gate keeps failing safe. The page guard (more than 100 runs) uses
  the unfiltered counts.
- `success` needs a run named exactly `check` that concluded `success`, in main's own run of
  `ci.yml` ("Rules" above). A rename, an added workflow,
  missing CI, or a `check` that concluded `skipped` or `neutral` (CI did not test the commit) gives
  `pending` and the existing 24-hour alert. So `check` must have no job-level `if:`, `name:` or
  `strategy:` (the last two rename the run), which a test asserts. Other runs keep the rule: skipped
  and neutral count as passed.

The normal suite is the other way in: CI and the server's version check both run it, and a red
version check sends the server back. So `ops/process-check.test.mjs` stays out of it: `ops/` is in
no test project there, and the process job runs the file by exact path (a glob that matches nothing
passes with 0 tests). The files still go through the project's linter and formatter, like any file.

What keeps this true: `ops/process-check.test.mjs` asserts the job id in `process.yml` equals the name
in `ci-status.sh`, and that the job sets no `name:` (it would rename the check run). The gate's own
tests (`ops/ci-status.test.mjs` in the templates; in a project they belong in the normal suite, so
they run in the job the server waits on) read every workflow file: only `ci.yml` has a job `check`,
only `process.yml` a job `process-check`, no other job is named either, neither job sets a job-level
`name:` or `strategy:`, `check` runs `pnpm check:all` and `pnpm build` with no step-level `if:` and
no `continue-on-error`, and no workflow uses YAML anchors, aliases or merge keys (the tests read
jobs by indent, so `<<: *base` could carry an `if:` past them). A step's `name:` is fine. They also
check the second word (only that exact name; skipped, neutral or none is `missing`), and
`ops/update-server.test.mjs` runs the update script on a synthetic clone: a red process run holds
it and alerts once, a deleted workflow waits, one word back is never green, the 24-hour alert
sends only `pending` or `unknown` with `--gate process`, and a repo without the workflow makes the
one-word call.

### Adding it to a project

Two pushes, in this order. The server runs its installed `ci-status.sh` against the new commit, so the
filter only takes effect after an update:

1. Push the new `ops/ci-status.sh`, `ops/update-server.sh` and their tests (no process workflow
   yet, so the update reads no process run). The condition for the second push, run on the server
   from the repo, with `<state folder>` the folder holding `update.log`:

   ```bash
   s="$(git rev-parse --short HEAD)" && if [ "$(grep -c process-check ops/ci-status.sh)" = 1 ] && grep -qE "<App> is up: .* -> $s " <state folder>/update.log; then echo "OK $s"; else echo "NOT YET"; fi
   ```

   It wants `OK <short sha>`. It reads HEAD rather than the first push's sha, because a submodule bump
   pushed with it makes HEAD a later commit. The grep alone is not enough: an update merges first and
   runs its checks after, so during an update that then fails and goes back, it reads 1. Only the
   automatic update writes that log line, so an update by hand leaves `NOT YET` with the filter
   installed: push any later commit other than the next step's, let it install, and run this again.
2. Only then push the workflow, script, tests and config, and add `.github/workflows/` and the
   `ops/process-check` files to the profile's Paths. Before this push, replay recent commits under
   the new config in a scratch clone: on a commit about 20 back, commit the config, cherry-pick the
   commits after it (a task's closing commit is empty, hence `--allow-empty`):
   `git cherry-pick --allow-empty $(git rev-list --reverse --no-merges <that commit>..origin/main)`,
   then run the new script from there on `<that config commit> HEAD`. What fails (an uppercase
   slug, trailers apart from the attribution) is a habit to change before the first real runs go
   red on it, and from this push on a red run holds the server's update; nothing is rewritten.
   The script's failure message points at `docs/ci.md`, so the project needs a short one with a
   "Process check" section. The script and its test stay byte-identical to the templates, so a
   project whose linter does not declare Node's `process` and `console` for `.mjs` files adds that
   for these two files.

A project already running the check, or adding the gate later, takes it whole:
- `ci-status.sh` and `update-server.sh` together, with `ci-status.test.mjs` and
  `update-server.test.mjs`: where the workflow is, the update script asks for two words, and one
  back waits as `unknown`.
- Its alert command gives `--step process` (a red process run) and `--gate process` (the 24-hour
  wait on the process check) their own text, puts the gate in its de-duplication subject (so a
  wait on CI and one on the process check are told apart), and has a test for each.
- A project with its own update script ports `ci_status`, `process_gated`, `gate_of` and the
  24-hour alert's mapping (`pending`, else `unknown`, plus `--gate process`), and adapts the
  tests.

To undo, go the other way: remove the workflow and update the server by hand once (the automatic
update waits on a push that deletes it, as on a missing run), then revert the filter. With the
filter gone and the job still running, a red process run holds the server back again, from the push
after the revert: the revert itself goes in under the installed filter.

### Limits

- Trailers are self-reported. This catches a forgotten review, not a false claim.
- A push that edits `process.yml` or the script runs its own edited version, and GitHub reads the
  workflow from the pushed commit. Only the config is also judged by its earlier version. Both files
  are on the Paths list, so such an edit is Tier 2 by path, and a person reads that diff.
- CI does not fetch the private submodule, so its code and its rules file are unverified there: a
  listed path passes only in CI, as the notice and `not fetched 1`. Its files are judged by hand,
  where it is checked out and one not read fails.
- Reviewers that depend on whether a change is visible (UX, trust) are not required: "visible" is not
  a path.
- A symlink at a trust path, or an `@` import in a rules file, moves that content to its target's
  floor; a review of the link or import refuses a target off the Paths list.
- Deleting the workflow silences the check, and nothing inside it can detect that. The Paths list
  makes the deletion Tier 2, the setup review counts process runs, and the server's automatic
  update waits on that push.
- The server reads only the run of the commit it would install, the newest push it fetched. A red
  push followed by another push before its next check (5 minutes) is never seen red there; the
  email and `--audit` still show it. A newer push's green run releases a hold without closing the
  earlier task: each push is judged on its own.
