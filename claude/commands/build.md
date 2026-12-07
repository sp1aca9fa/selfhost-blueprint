---
description: Build, check, review, triage and fix one task autonomously (projects with docs/agents.md); report once at the end
argument-hint: <what to build or change>
---

Task: $ARGUMENTS

After a compaction this file comes back cut at about 5,000 tokens, or not at all (Claude Code keeps
only the start of a command, within a budget shared by all of them): before the next step, Read
`~/.claude/commands/build.md` again from the section the cut copy stops in to the end of the file
(all of it if no copy came back).

This file is the loop for every project built on the blueprint, used by `/build` and read by the
main session before any Tier 1-3 work done without `/build`, and before any doc change at doc level
1-3 (section 9). The project's `docs/agents.md` (its profile) gives what differs: risk class,
trust-territory paths, models and efforts, owner list, standing rules, CHECKS, paths. No profile:
say so and stop. Only the blueprint repo itself runs without one (top level `$B` or one of its
worktrees: `readlink -f "$(git rev-parse --git-common-dir)"` against `readlink -f "$B/.git"`; or
a run-folder clone: `readlink -f <origin>` against `readlink -f "$B"`): class A's rows
(`$B/claude/README.md`), its ledgers in
`$B/private/ledgers/` (committed in the private repo).

Section 9 (doc review), and every rule here that names it or a doc level, applies only in a project
that has adopted it: its `CLAUDE.md` points to section 9 ("after adoption" means from that commit).
Elsewhere those rules are skipped and docs stay plain Tier 0. Adopted, but the profile has no "Doc
levels": say so and stop.

Do not message the owner until done, except for an owner stop (section 4). Finish with the
report format from the project's `CLAUDE.md` and nothing else.

## 1. Tier

Decide by the changed files: the files the spec will touch, or the chunk's
`git -c diff.relative=false -c core.quotePath=false diff --name-only --no-renames --ignore-submodules=none <range>`
(working tree: `HEAD`, plus `git -c core.quotePath=false ls-files --others --exclude-standard`;
on every git listing in this section, these `-c` pairs keep the user's git config from cutting or
quoting the paths) and the same in each
submodule with `git -C <sub>`,
from the id in the parent's `HEAD` (a range: its two pointer ids), prefixed `<sub>/`; a submodule
with no id at one end (added or removed): every file `git ls-tree -r --name-only <the other id>`
lists in its repo (removed, its folder gone:
`--git-dir="$(git rev-parse --git-dir)/modules/<name>" --work-tree=.`, `<name>` its `.gitmodules`
name in the parent at the other id), prefixed `<sub>/`; a listing that fails: Tier 3. The same in
each nested repo that is not a submodule (the blueprint's `private/`) with `git -C <repo>`, from its
id at the task's start (logged), prefixed `<repo>/`. The highest tier wins; log the file or trigger
that decided it.

| Tier | What | Examples | Handling |
|---|---|---|---|
| 0 | Nothing a user, a job or the data can notice | docs, notes, comments, tests only, a rename with unchanged tests, config with no behavior change | no spec; CHECKS only; never reviewed "to be safe" (exceptions: `Mode: actions`, section 6; doc review, section 9) |
| 1 | Behavior changes, none in trust territory (a measure or report that feeds a money decision or a backup is Tier 2) | CLI output and glue, dev tooling, ops scripts that write no stored data, UI that shows no numbers, signals or money, new texts | spec; `builder`; CHECKS; no per-task review: the weekly system review covers its code and pages (section 10) |
| 2 | Any file on the profile's trust-territory or Security paths, or a new page | data collection and parsing, checks, calculations, money, alerts, auth and access, migrations, backups and restore, imports, deletes, server scripts that deploy or write data | spec; `builder-heavy` (routine chunks `builder`, section 5 step 4); CHECKS; `code-reviewer` (+ `ux-reviewer`, `trust-reviewer` if visible); logic fixes re-reviewed |
| 3 | Tier 2 that the normal loop cannot verify (triggers below) | a backfill on real data, a new hash-chain format, the self-update path, a check's own code | section 2 |

Tier 3 triggers (only these, never mere doubt):
- a. An irreversible action on real data: a rewrite or drop in a migration, a backfill, a bulk
  delete, a restore. Exception: in a class B project, a one-off meeting every condition of the
  recoverable route (end of section 2) is Tier 2 with that route's steps; section 4 still applies.
- b. The safety net's own code: data checks, health grading, gates, CI, fault injection, alert
  delivery, an edit to this file or a shared agent's text changing reviewer inputs (the text of a
  reviewer, `triage`, `summarizer`, `acceptance-tester` or the challenger; what a review or drill is
  given), gates (a tier, trigger, review, check, drill, rehearsal, fault injection, back-check or
  owner gate; any check the main session runs (a fact list, a trailer or usage check, a count or
  limit); what triage (section 5, step 7) rejects, parks or drops; anything section 2 step 7's
  last bullet lists as letting more through; a never, only or must rule on stored data, access,
  secrets, commits, pushes, dependencies or public text, here or in a builder's text, or an
  agent's or session's do-not rule) or thresholds (a count or limit), a profile edit narrowing the
  project's doc review (section 9, "Levels"; section 2, step 7).
- c. An integrity format: hashed or append-only records, canonical serialization, the backup
  format, signatures; authentication or cryptography design (not a routine access check).
- d. A change across repos or the server at once: deploy and self-update, systemd units,
  migration order against a deploy.
- e. A Tier 2 bug still open after 2 fix rounds.

Moves:
- Doubt between 0, 1 and 2: take the higher one.
- A Tier 0 or 1 change that fails CHECKS twice moves up one tier.
- A Tier 2 bug still open after 2 fix rounds moves to Tier 3 (trigger e), not to the owner.
- A Tier 3 change still open after its second approach: section 4, rows 6a-6b, with the evidence.

The shared setup (the blueprint, `B=$(readlink -f ~/.claude/commands)/../..`): an edit to this file
or a shared agent's text is trigger b only when it changes reviewer inputs, gates or thresholds as
trigger b lists them. Any other is Tier 2, drafted in the run folder: its spec's acceptance criteria
quote trigger b's list and section 2 step 7's let-through list word for word and say the edit
changes none of them, with each changed sentence and why, and `log.md` copies it; every fix-round
edit to such a text adds its sentences to the spec's list and is re-reviewed against the criterion;
any `code-reviewer` finding or ask about this criterion, or that the edit drops or loosens a rule,
makes it Tier 3, and the main session records it and never rejects, merges or resolves it by
editing. Trigger b also takes a tools edit
that changes how drills are scored,
a hash, or what the setup view calls current (section 2, step 4 is shown by the tools' existing
planted-miss tests). Any other edit to its tools alone is Tier 2, reviewed by `code-reviewer` at the
project's row, except a tool that only reads and reports and whose output no gate, rule, count
limit or start decision acts on, which is Tier 1 (in doubt, Tier 2; `log.md`:
`tier 1: tool <file> reads and reports`).
CHECKS for any blueprint edit: `node --test` on `tools/*.test.mjs`,
`templates/ops/*.test.mjs`, `templates/design/*.test.mjs` and `templates/e2e/*.test.mjs` in the
checkout that holds the edit, never on `$B` (the live base, at `main`: it would test `main`'s code,
a silent pass) (globs unquoted, so zsh fails on a missing folder; a run of 0 tests is a failure),
with `SHIP_MD=<draft>` while this file is a draft, and again once it lands.
Owner items about the shared setup go only to `$B/private/global-actions.md`, never to a project's
actions file.

## 2. Tier 3 handling

The strongest automated layer, before anything reaches the owner.
1. Plan (a new design first runs the challenger's blind step, section 8): `builder-heavy` (Tier 3 row) writes `.agent-runs/<date>-<slug>/plan.md`: the change,
   its expected gain and size limit (section 5 step 3), how it could fail silently, how it is
   undone, how it is rehearsed, the expected rehearsal output. `code-reviewer` reviews the plan (`Mode: plan`) before any code; one round of plan
   fixes.
2. Build from the plan.
3. Rehearse every irreversible step on a copy (synthetic data or a backup copy) with a tested
   way back; the output must match the plan's expected output. While fixing, rehearse on a small
   sample; the evidence is one full run at the end. The real run on the server is then one owner
   step with the rehearsal's evidence attached: hands, since the session cannot reach the server
   (section 4, Steps), not a decision.
4. Safety-net changes (trigger b): fault injection shows every fault caught before is still
   caught. For a profile edit narrowing the project's doc review, step 7's back-check stands in for
   it: the project session commits the patch once the back-check call is logged.
5. Review: `code-reviewer` (normal). Add `code-reviewer` with `Mode: adversarial`, in parallel, and
   `triage` to merge, only when trigger a, c, d or e applies, or the built change touches auth, access,
   secrets, money, stored-data writes, backups, a data check, health grading or alert whose failure is
   silent, a guard (a hook, a sandbox or permission file, the push guard, the stop gate, the seed
   guard), a tool whose output a gate, count limit or start decision acts on (`usage.mjs`,
   `setup-view.mjs`, `settings-tighten.mjs`), rule or agent text that decides where files are written or pushed, or a file on the profile's Security paths (in
   doubt, it runs) (`log.md`: `adversarial: <trigger or what it touches>` or
   `adversarial: none (b only, <why>)`);
   with one reviewer the main session triages (section 5, step 7).
6. Fixes: at most 2 rounds. One third round (never for doc hunks, section 9; never in a second
   approach) only when each fix is the replacement its own finding proposes, quoted in that
   reviewer's report saved in full (never triage's text, never two merged), committed character for
   character, or restores removed text a finding asks back (given the finding the removal fixed); a
   code fix adds a test failing without it. Then CHECKS, a `grep -cF` (the quoted text and the
   file both through `tr -s ' \n' ' '`) that each text is in place, and a re-review by that
   reviewer in its
   mode; what it finds is still open, never another round. `log.md` per fix:
   `Third round (G34): <finding> <report> grep ok`, and for a code fix
   `; <test> failed without the fix` with its output. Still open: one different approach or a
   smaller scope (a new plan, the same steps). Still open: section 4, rows 6a-6b.
7. Setup edits (this file or a shared agent's text at trigger b, the profile's domain checklist, a profile edit
   narrowing the project's doc review (section 9, "Levels"), the tools at trigger b):
   `claude/` is live once the owner advances the base, so draft in the run folder; a profile edit
   is held as a patch there
   and lands as one commit by the project session (step 4), and its reviews get the patch's path as the change
   (doc reviewers: the patch in place of the range). First run `build` on
   `$B/private/global-actions.md`, then read it (section 1). Before the edit lands or counts as done, by what it changes; the Tier 3
   reviews check which kind it is:
   - A doc reviewer's text, while `drill.mjs` has no doc cases: the back-check of the third bullet
     instead of drills.
   - A reviewer's text or the checklist: rerun the drills for the affected reviewers (section 7), a
     text edit with `--agents-dir <draft folder> --reviewer <name>`. A lower caught count than the
     last complete batch blocks landing unless a single rerun (no second) at the n
     `drill.mjs compare` printed is not below the last complete batch's count; both counts are
     logged (section 4). A typo is never fixed alone: one in a shared agent's text goes to the
     global actions file's "Waiting for the next edit", one in a checklist to that project's to-do
     list, each with the file and line; the next real edit of that text takes it.
   - What code reviewers get in a normal review (section 5, step 6's code-reviewer sentence): the
     change goes into `REVIEWER_INPUTS` in the `tools/drill.mjs` of the checkout that holds the edit
     (`$B`'s copy is read-only), which builds both that sentence and
     the drill prompt; a test fails while the two differ. Then the drills for every project, each
     project's batch an item in the global actions file, since the view's hash cannot see this edit
     and still prints `current`. An item is done only when that project's drill ledger holds a
     complete batch for the reviewer run after `git -C "$B" merge-base --is-ancestor <commit> HEAD`
     exited 0 (the live base holds the edit; a batch before the owner's advance builds the old
     prompt); until then reports keep
     it under Open issues by name.
   - Any other edit, other prompts included (modes, UX and trust inputs, finding limits): no drills,
     since reviewers never read this file and a batch cannot see it. One that could let more through
     (fewer or lighter reviews, a lower finding limit, a narrower tier or trigger, findings parked
     or dropped, a profile edit narrowing the project's doc review) gets a back-check: a fresh
     `code-reviewer` at the Tier 3 row applies the new rule to every project's (for a profile edit,
     that project's) past task logs, saved reports and ledger rows, and counts which findings or
     reviews it would have changed and how serious they were (`severe`, accepted). It says how many
     tasks it read in full; a task without saved reports is unknown, never none. Its prompt asks for
     a count table, not findings, so the 12-finding limit does not apply. One agent-ledger row,
     reviewer `back-check`: `findings` the ones it would have changed, `accepted` those of them once
     accepted, `rejected` the rest, `duplicate` 0, `severe` those once rated severe, `fix_caused` 0.
     An edit that would have changed a finding once rated severe and accepted does not land (a
     blocked edit is narrowed and back-checked again, or dropped, logged); else Claude decides,
     logged with the counts (section 4). A `claude/` edit then lands at the owner's merge, a profile
     patch by the project session. The edit also adds its rule to section 7's list (a profile edit:
     to the profile's "Setup changes") and says what a task's `log.md` records each time it is used.

**Recoverable route (class B only).** For a one-time change to stored data that meets all of these.
A condition in doubt counts as false, and then the task stays Tier 3.
- No other Tier 3 trigger applies, and it is not a backfill.
- It writes only the columns the plan names and adds rows only to a table of its own. A collected
  value (a price, a title) never changes.
- It touches no auth, access or account data, no row scoped to one user, and no integrity format.
- Its undo is its own command, not a restore of the backup. The rehearsal runs the change, a
  person's edit on a changed row, one full scheduled cycle, the undo and one more cycle, and compares
  the whole database with a copy given the same edit and the same cycles without the run. The log
  names every table or settings key that differs, with why it is harmless.
- Neither the run, its undo nor the scheduled jobs after them send anything outside the app because
  of it, shown by that same comparison. A send that cannot be held back, or the memory of one that
  the undo does not restore, means this route does not apply.
- A backup is taken before the real run, under a name no later command can overwrite.

Steps, at the profile's Tier 2 efforts, with the log naming how each condition was met. Each prompt
names this route and its mode.
1. Plan and plan review as in step 1 of the list above. The plan also says, for each step, what
   happens if it is run twice or killed there, and it names these guards and no others: a dry run by
   default, a refusal while another job writes the same data, a refusal with no fresh backup, the
   undo, and a stated row count that must match. Another guard needs a named failure seen in the
   rehearsal or the reviews. The plan review's prompt lists the conditions and asks the reviewer to
   break each.
2. Build and rehearse as in steps 2 and 3 of the list above, on synthetic data or the one copy the
   project's rules allow, never on a backup. Rows Claude may not read are rehearsed by an owner
   command printing only counts and checksums. A fault script is part of the rehearsal: it kills the
   command at every write step and reruns it both at once and after one scheduled cycle, kills the
   undo and reruns it, runs the command twice in a row and twice at once, shows a refusal when the
   backup fails, and restores that run's own backup of the copy onto another copy.
3. `code-reviewer`, normal, reading real data only through that same copy. Then the usual triage and
   fixes.
4. After those fixes, one `code-reviewer` pass with `Mode: adversarial`, its prompt limited to kill,
   rerun, two runs at once, undo, backup, a guard failing open, and any way the real command can
   differ from what was rehearsed; at most 5 findings. Its logic fixes get one fix round of their
   own, outside section 5 step 7's count, re-reviewed by a normal pass, not another adversarial one.
   Still open: trigger e.
5. After the last fix, the fault script and the full rehearsal run again on the final commit, and
   the owner's step names that commit. The real run and any undo stay owner steps (hands, as in
   step 3 of the first list).

On this route commits carry `Ship-Tier: 2`, and the task's last commit adds
`Ship-Reviews: code-reviewer`. A condition found false before the real run, by a finding a test does
not disprove, restarts the task at step 1 of this section's first list (Tier 3's own steps, not this
route's), at Tier 3 efforts; earlier reviews do not count, and its last commit carries `Ship-Tier: 3`
and the `Ship-Reviews:` that section 5, step 8 gives for Tier 3. Found false after the real run: an owner item with the
undo.

## 3. Models and efforts

Use the profile's table exactly, for every agent started (`model` and `effort`). Allowed
changes, only these: a builder that failed twice hands over to `builder-heavy`; the exceptions
the profile's table names (for example auth work at `high`). Never below the table. A doc reviewer
(section 9) the profile has no row for yet: the class table's row for the profile's risk class
(`$B/claude/README.md`).

## 4. Questions: sort before asking

Every would-be question is one of four kinds; only the last stops anything.
1. A fact: look it up (code, docs, the provider's current docs). Never ask.
2. A convention: take the usual default; list it under "Assumed" and log it (below).
3. A reversible choice: take the recommended option, keep it easy to undo, report and log it.
4. An owner choice (the owner's G46): only what they want (features, targets, scope), facts only
   they know, their identity or hands, making something public, money moved or data that cannot be
   restored, and anything whose worst case is someone's data leaving. Claude's reading of G46 (the
   owner changes it at global actions D8): money moved is a payment, transfer or order the action
   itself executes (not 2d, nor 1b's code that later trades); data leaving is private data reaching
   anyone outside what the owner owns or already uses, the owner's only as a change's purpose or a
   risk the reviews leave open; what the owner gets is which quantities, signals or features exist
   and any target or limit the requirements set (another computed value of an existing quantity is
   5c, logged with the difference and the reference value). The rest is Claude's. The categories win
   over any row. A Claude row's condition in doubt counts as unmet. Unmet: Claude skips that option
   and logs it (1a: the deploy waits for rollback; 2a: wait until the version is 7 days old, or
   another library or its own code; 2b: another service or its own code; 5c: the conservative
   reading); the owner's only when (a) Claude still wants that option and the unmet condition is
   itself a category (2b's sending nothing private, 2d's cap, 4a), or (b) no alternative exists
   (asked as a want: "feature X carries this risk").
   Doubt on 1c, 3a, 4b or 5b goes to the owner.
   Also the owner's (G46 narrowed, 2026-12-07, W100): a choice that departs from an every-app
   direction (the blueprint's `docs/directions.md`) or from a choice the owner already made in another
   project; Claude checks the other projects' answer before treating such a choice as its own.

   | Row | Who | When |
   |---|---|---|
   | 1a | Claude | a reviewed deploy with automatic rollback, to a private repo or the box; the push stays a batched owner step until G44's checker exists |
   | 1b | Claude | a deploy changing money, live signals or production data, with a work-log line; its data change also meets 4a, else 4b |
   | 1c | owner | what deploys, or where |
   | 2a | Claude | an open-source library, a version bump or a lockfile refresh meeting the 2a list below |
   | 2b | Claude | a public read-only service, no account or cost, within its terms, sending nothing private (no holdings, keys, personal data, the owner's identity) |
   | 2c | owner | opening or paying for an account; a sign-in |
   | 2d | Claude | metered use of an account the owner already pays for, keeping this project's costs in the calendar month under the profile's monthly cap, with its currency (none set: 0); over: owner |
   | 3a | owner | making anything public: a repo, page, post or release; a push to a public repo (until G44 settles it) |
   | 3b | Claude | private pages or repos, drafts |
   | 4a | Claude | an irreversible action on real data (still Tier 3) whose run block passed its rehearsal with the 4a checks below |
   | 4b | owner | any other irreversible action on real data; messages sent in the owner's name; money moved |
   | 5a | Claude | a conflict with the requirements where something names the current side (section 9, item 1) |
   | 5b | owner | a change to what the owner gets (a money figure's currency or period included), or to a target or the scope |
   | 5c | Claude | a technical or statistical detail the requirements leave open, with a standard answer; how a page shows things (rounding, units but not a money figure's currency or period, decimals, formats) |
   | 6a | Claude | a Tier 3 change still open after its second approach (section 2) that a test settles |
   | 6b | owner | one whose open point changes what the owner gets (a smaller scope or a shelved change counts) or hits a category, asked as a want with its worst case; else Claude takes the option whose failure is loud and reversible, logged |

   2a list: the name its official docs give (no look-alike); first published 90 or more days ago,
   and the pinned version and every version the lockfile change adds or bumps 7 or more days old
   (the package manager's setting where it has one: pnpm `minimumReleaseAge`, npm `--before`),
   stated in the log; a licence the project allows (else MIT, BSD, ISC, Apache-2.0); in a public
   repo, no package the lockfile change brings under GPL, LGPL or AGPL (a new name, or a name
   already there whose licence changed to one of them; a new version under the same licence is not
   one; `pnpm licenses list --json` before and after, the new names and changed licences logged); a
   release
   within 12 months; no open advisory in its tree; no install script (or one reviewed); pinned; its
   transitive count stated; `security-reviewer` on the manifest and lockfile. A bump fixing an open
   advisory: only that package, at the advisory's fixed-in version, skips the 7 days (pnpm
   `minimumReleaseAgeExclude` naming it, removed once that version is 7 days old, a to-do with the
   date); every other version the change adds still waits; `security-reviewer` also diffs that
   version's published contents against the version it replaces; logged. Only the main session adds
   a dependency.
   4a checks, inside the owner's run block: a backup under a unique name, its listing or checksum
   checked; the restore-test date from the ops notes the project's rules name, aborting when none or
   over 30 days old (or the rules' fewer); OK printed. 4a also needs a way back, rehearsed (section
   2 step 3), that loses nothing written after the action.
   The profile's "Owner decides" only adds the project's own wants, private facts and identity or
   hands items. A wider entry makes no owner stop: Claude decides and logs it, and the setup review
   (section 7) flags it for removal. Doc reviews: section 9's list, within this rule.
   Steps: identity or hands (a sign-in, passkey, payment, physical machine, account-owner setting):
   owner. Blocked only by the sandbox or permissions (a push, ssh, a server command, section 2 step
   3's real run): automate, one setup item per kind (shared setup: the global actions file) or the
   open item covering it, adding the task's need (pushes: G44), never built inside the task; until
   then one batched owner block. Landing a `claude/` edit: the owner's merge, kept on purpose (live
   on save). A look Claude could take itself (crawler, Playwright, logs, CI): Claude. Reading for
   awareness: no step.

Then:
- Calls of kinds 3-4, and of kind 2 on data, calculations, money, statistics or tax, are logged
  with their reason in the assumptions file the project's rules name (none: `assumptions.md` beside
  its actions file, never in a public repo), newest first; other conventions in the task's build
  record. Shared setup: under `## E. Decided` in `$B/private/global-actions-done.md`, as
  `- <date>: <id or slug>: Claude's call: <call, reason>`.
- The profile's "Standing rules" settle questions the owner already answered once; apply them,
  never ask again. When the owner settles a new kind of question, add it there.
- Never block on the owner: an owner choice goes into the actions file (section C) with a
  recommendation; the work goes on up to that point and with everything else. Everything the
  owner must do or decide goes only in the actions file, never in the report and never mid-run;
  the report says only whether there is anything new there.
- Prefer the route that needs no permission: add-only changes, a setting off by default, a
  dry-run mode, a rehearsal on a copy.
- Steps on the owner's machines: one copy-paste block with the expected output; scripts check
  themselves and print OK or the exact failure.
- A disagreement with a reviewer is settled by a test or the requirements, never by asking.

## 5. The loop

1. Read the current stage or phase and the requirement sections the task touches.
   The first task of a stage, and any task choosing something an every-app direction covers (the
   blueprint's `docs/directions.md`: sign-in, design, languages, repos, backups, updates, alerts, reach,
   data, pages): read the profile's "Directions" answers and run
   `node "$(readlink -f ~/.claude/commands)/../../tools/directions-check.mjs" .`; a choice that departs
   from one, or from a choice the owner made in another project, is the owner's (section 4), never a
   judgment call.
2. Tier (section 1). Read `<ledger folder>/trims-off.txt` (an A90 trim it names is off, section 7)
   and `system-review.txt` (its last line over 14 days old and `origin/main` has commits past that sha: section 10 runs
   before any other task; no file: section 10 creates it).
3. Tier 1-3: spec in `.agent-runs/<date>-<slug>/spec.md` from the profile's spec template: goal,
   acceptance criteria, user tasks (visible changes), the requirement sections it rests on (point,
   don't copy), pages touched, the files each builder may edit (a limit, not a reading list), tier.
   Unclear current-stage details: the conservative reading, under "Assumed". Unclear later-stage
   details: left out; a want goes to the owner (section 4, row 5b), a technical detail is decided
   and logged (5c). The doc text a spec rests on is reviewed first where
   section 9's "When" says so. A number, rule or reading under "Assumed" that the doc it points to
   does not hold is written into that doc in this task (section 9).
   A new feature or one-off also states its expected gain, in numbers, and a size limit in lines.
   When a measured gain comes in small (a review's "adds 1 of 34") or the limit breaks, stop before
   adding guards, fix rounds or stop tests: the main session compares gain and cost, then drops or
   shelves the feature or records in the log why it goes on. Dropping something the owner asked
   for by name is an owner choice (section 4, row 5b). Nothing the requirements or the domain checklist
   require is dropped this way. With the spec the main session starts the task's build record
   (format: the blueprint's `docs/claude-setup.md`) with the spec's `Trigger:`, the expected result
   and its session line: `$CLAUDE_CODE_SESSION_ID` if this grep succeeds, else `id unknown` with the
   folder and machine: `grep -qs '<date>-<slug>' ~/.claude/projects/*/"$CLAUDE_CODE_SESSION_ID".jsonl`.
4. Build chunk by chunk: `builder` for Tier 1 and the routine chunks below, `builder-heavy` for the
   rest of Tier 2, all of Tier 3, design, an ambiguous spec, or after a builder failed twice. Give the spec path, the chunk and CHECKS; never
   paste code. Small changes the project's `CLAUDE.md` names, the main session does itself (an
   agent starts cold). To keep builders cheap:
   - Each agent's description starts `<slug>: ` (the task's `Ship-Task` slug), so spend can be
     counted per task; the main session checks the description against `^[a-z0-9][a-z0-9-]*: `
     before each start (where the agent slug gate is wired, `docs/claude-setup.md`, it refuses
     a start without the prefix).
   - A start map goes in the builder's prompt: the files to read first and the facts already
     settled. Never in the spec, since reviewers read the spec and should look for themselves.
   - A new chunk gets a new builder.
   - Routine chunks of a Tier 1 or 2 task go to `builder` (G47 (2)) when the spec settles what to
     build and the chunk touches no trust-territory or Security path: tests of code outside trust
     territory, glue, docs, ops scripts that write no stored data, UI that shows no numbers, signals
     or money. `builder-heavy` takes every other chunk: trust territory and its tests, judgment
     calls, a builder's second failure (section 3) and every Tier 3 chunk, plan and build (the
     profile's Tier 3 row). `log.md`: `builder: <chunk> routine|heavy (<why>)`.
   - Parallel builders: each brief names that builder's own scratch folder by absolute path,
     `<run folder>/scratch-<A|B|...>`.
   - An agent that will run a long job (a rehearsal) is started in the background. It runs the job
     with `run_in_background`, ends its turn and wakes on the exit notice. Never poll a log: each
     poll re-reads the whole context.
   - Finished agents are stopped (W105): an agent's part is over when no resume is left for it: a
     builder once its task's review and fix rounds are closed (the commit or report step), a reviewer
     once triage of its last round is done. The main session then stops it with TaskStop as part of
     handling that report, so a hung shell cannot wake it later in a worktree the task has moved past.
     Never stopped: an agent with a fix round or re-check pending, one cut by a limit (a partial
     report) or waiting for a resume. Before stopping: the report is filed (hand-off updated, findings
     triaged, follow-ups recorded); `git status` in its worktree is clean or each file is committed or
     named in the hand-off; any question for it is asked first. Only agents this session started,
     taken from the hand-off's list of running agents. Never poll or list agents to find finished
     ones: stopping happens only on a report received. The task's report names each stopped agent and
     what its shells ran; a test or check whose result is still needed is rerun.
   - The main session makes small fixes itself (a few lines, one area). A subagent's cache lasts about 5 minutes, so
     resuming one that sat idle longer rewrites its whole context: past about 150k, start a fresh
     builder with the spec, the log and the findings instead.
5. Gates: CHECKS, its output to `<run folder>/checks.txt` (absolute path), the file removed first
   and the whole line grouped so every command writes there and the first failure is the status:
   `rm -f <file>; { <CHECKS>; } > <file> 2>&1; echo "exit $?"` (several commands joined with `&&`
   inside the braces, never `;`). The gate passes only on `exit 0` with more than 0 tests run
   (`node --test`: `ℹ tests 0` fails, as section 1's CHECKS line says); anything else, or no file,
   fails. The session reads only the counts and failure lines, never the whole file: `node --test`:
   `grep -nE '^ℹ (tests|fail) |✖' <file>`; another runner: the pattern the profile's CHECKS names,
   with none named `tail -n 40 <file>`; on failure a small fix by the main session, otherwise back to a builder (step 4),
   at most 2 tries. Visible changes: the page crawler once for the changed pages, when the profile
   names one; with an acceptance file, its E2E command (the crawler gate is one of its specs), run
   only once `cmp` finds the project's `e2e/launch.mjs` and `e2e/verdict.mjs` equal to
   `$B/templates/e2e/`'s (a difference fails the gate: `e2e: launcher differs from the blueprint`).
6. Review: the tier's reviewers in one message (parallel). Code reviewers get the commit range (or
   the working tree), the spec path and the CHECKS output. UX and trust reviewers get only
   screenshot paths and one line per page on its purpose, nothing else. Each gets at most about 15
   screenshots, split by page (all widths and themes of a page to one), then by language, then by
   state; more go to more of them in that message. Every screenshot of a changed page goes to some
   `ux-reviewer` (Tier 1: in section 10's batch instead), and each of a page in trust territory to
   some `trust-reviewer`; any not sent:
   `log.md` `ux:` (or `trust:`) `not sent <files>` and the not-tested list. Doc hunks at doc level 1-3
   add their doc reviewers to this message, with one triage for all (section 9). Visible changes add
   `acceptance-tester` (Tier 1: in section 10 instead) when the profile names an acceptance file (else `log.md`: `acceptance: none`)
   and the spec has user tasks (else `acceptance: no user tasks`). The main session first repeats
   step 5's `cmp` (a difference: `acceptance: not run (launcher differs from the blueprint)`), then
   runs that file's seed guard test alone; only when it exits 0 and prints
   `seed guard: passed <N> of <N>` with N the count that file states does it copy that line,
   `; exit 0` added, into the tester's prompt, never typed (else `acceptance: seed not guarded`). It
   never seeds or starts the dev command itself (each "Run one script" does, through the launcher).
   The tester gets the spec and file paths, the URL, the run folder and that line. `REFUSED`:
   `acceptance: refused <n>: <what>`, fixed in the project, never by changing the inputs. `NOT RUN`:
   one retry, then `acceptance: not run (<why>)`. Refused, not run or not guarded: all user tasks on
   the not-tested list and an open issue. Tier 2 and 3 add `security-reviewer` when a file in the
   built change (section 1's git form) is under the profile's Security paths (none:
   `security: no Security paths`). It gets the range, the spec path, the CHECKS output, the
   profile's Security paths, entry points (all; touched: its file changed) and Assets, those files
   and new handler files there. A touched one not under `Checked:` or `not reached:` counts as not
   reached: one rerun alone, then `log.md` and the report's open issues name each left and each
   `not listed:` (to add to the profile). A review stopped by a limit (below) counts only once its
   resumed or fresh run returns a full report; triage waits for it. Screenshots a UX or trust
   reviewer named "not reviewed" or left off its opened list (all of them when that list is longer
   than its tool-use count, summed over its resumed runs) go once to fresh reviewers of that kind,
   at most about 15 each, split as above, with their pages' purpose lines; any still left: `log.md`
   `ux: not reviewed <files>` (or `trust:`) and the not-tested list. Triage waits for them too.
7. Triage: the main session checks a single reviewer's findings against the code itself; `triage`
   with two or more. Fix what is right, take the recommended option on cosmetic asks, skip what is
   wrong; owner choices to the actions file. Triage's `owner` and `cosmetic` marks and a builder's
   "Decisions for the owner" and `dependency:` lines are hints: each is sorted by section 4 first,
   those re-sorted as Claude's logged as decided; every builder `Assumptions:` and triage `ASSUMED:`
   line is logged as section 4 says. Fixes in one batch. Re-review only Tier 2 and 3 logic
   fixes, by the reviewer that found them, given only its own findings and the fix range: it checks
   each fix and every caller or reader of what the fix changed (the changed names searched across
   the repo), not the rest of the change (`log.md`: `re-review: fixes only`). A second full review
   only on Security paths or under Tier 3 trigger a, c, d or e. At most 2 fix rounds (Tier 3: section 2 step 6).
   Before triage the tester's lines
   must match the spec's user tasks one to one, `Counts:` adding up to their number (a task with no
   line: cut off, rerun those alone); each `unclear` goes to `log.md` (`acceptance: unclear <task>`)
   and the not-tested list. Each `failed` script is rerun once (every rerun by "Run one script");
   one that then passes goes to triage as intermittent
   with both outputs (accepted if caused in the app, rejected if in the script), kept in the run
   folder until fixed. An expected value changes only once a wrong spec is fixed. Before step 8
   passing scripts move to the E2E folder and, after step 5's `cmp` again, the E2E command runs once
   (its `--expect` glob covers the moved files), counting only with `e2e verdict: ok` (else: handled
   like a failed script of this task);
   the moved scripts and any logic fix an acceptance finding led to go
   to a code reviewer (`code-reviewer` in a re-review, else `code-reviewer-light`): does each assert
   its task's values from the spec or fixture facts? In class B only:
   - No real impact: a finding the main session checked against the data, with no affected row and
     no job or person likely to produce one, goes to the project's to-do list with the query, the
     copy's date and what would make it non-zero; no fix or re-review. It counts as accepted,
     `severe` 0, and the log lists it. Rows the checked copy cannot hold (a `noAi` source, blanked
     text, anything newer than the copy) count as unknown, not as none. Never for auth, access or
     leaks between accounts; backups, restore or undo; gates, alert delivery, self-update or
     migrations; a failure that has not happened yet (a kill, a rerun, a refused fetch); a domain
     checklist item or the profile's named worst failure.
   - Fixes breeding findings: when a round after the first has at least 3 findings and most are
     `fix_caused`, those get no fix list; any others take the usual route. The main session decides,
     without asking the owner, whether that design should exist. If so, the findings take the usual
     route. If not, it simplifies or removes the design. That is the round's fix, re-reviewed as a
     logic fix, and it keeps a passing test for the finding the design answered; if it cannot, the
     design stays and the findings take the usual route. In Tier 3 it is the different approach of
     section 2 step 6. Findings left unfixed go to the to-do list and the log. A finding that would
     cost days of wrong values, lasting harm or the profile's named worst failure, or that touches
     auth, access, leaks, backup, restore or undo, is fixed as usual, and no such code or its fault
     test is removed this way. Step 3's limits on dropping apply.
8. Commit files by name (never `git add -A`); the owner pushes `main` and a local session never
   pushes (who decides a push or a deploy: section 4, rows 1a-1c, 3a and 3b). In the blueprint the
   owner pushes with
   `test "$(cat .git/commondir 2>/dev/null || echo .)" = . && git -c core.abbrev=no push`
   and ends the step with `cd ~ && "$B/claude/install.sh" --advance <sha>`, `<sha>` the full 40
   hex that push printed for `main`, never a local ref, `FETCH_HEAD` or a short id
   (`--reseat <sha>` after an amend or rebase), which fetches GitHub's `main` with every object
   checked and moves the live base to `<sha>` only when it is on `main`'s first-parent chain; the
   loop never runs either. A cloud task (Claude
   Code on the web) pushes only its own `claude/*` branch; to a public repo only when the owner's
   ask names that push (starting the task is not it) and after it has read the project's private
   rules file and checked its branch name, its commits and their messages for private names,
   `.env` files, keys and real data (unreadable or a hit: it pushes nothing and says why). It opens
   no pull request, writes no `Ship-Reviews:` and names the commit id it pushed in its report. Such
   a branch is never merged on GitHub (the server and `~/.claude` follow `main`): it reaches `main`
   only through a local session that runs this loop on the tip the cloud task's report names
   (`git rev-parse origin/claude/<x>` must match it; else the owner fetches, an owner step while the
   remote is ssh) at its tier and commits it, then the owner's push. It is read on GitHub, by
   `git diff main...origin/claude/<x>` from the main checkout, or in a separate clone or worktree
   in which no Claude session starts while its `.claude/`, `.mcp.json`, or any `CLAUDE.md` or
   `CLAUDE.local.md` differs from `main` (a session there runs that branch's settings, sandbox,
   hooks and MCP servers); never checked out in the main checkout (in the blueprint that makes it
   live). Each commit of a Tier 1-3 task ends
   with `Ship-Task: <slug>` (lowercase, digits and hyphens; public once pushed: no private names)
   and `Ship-Tier: <n>`, in one paragraph with the attribution, every line of it a trailer. Each
   task's last commit before a planned push adds `Ship-Reviews:` the reviewers that ran (Tier 3:
   `code-reviewer`, or with the adversarial pass `code-reviewer, code-reviewer-adversarial, triage`;
   Tier 1: `none`); with nothing left to fix, an `--allow-empty` commit carries it. A
   Tier 0 change on a code path (comment only, a rename) carries the first two plus
   `Ship-Tier-Why: <reason>`. A task with a doc hunk at doc level
   1-3, or one taken as wording only, in any tier, adds `Doc-Level:` and `Doc-Reviews:` (section 9)
   where `Ship-Reviews:` goes. A Tier 1-3 or doc-only task's commits add `Ship-From:` there, public:
   the trigger's item, to-do or backlog id (`C41`, `BL12`), `global <id>` for an item of the
   blueprint's global index (`global A39`: the project's own `A39` is another item),
   `request YYYY-MM-DD` or `escape <slug>`; the owner's words that answer or split an item take
   its id; a row with no id: no `Ship-From`, and the record's Why says where it came from. After
   each commit of such a task
   `git log -1 --format=%B | grep -ciE '^(ship|doc)-[a-z-]+:'` and
   `git log -1 --format='%(trailers:only,unfold)' | grep -cE '^(Ship-(Task|Tier|Tier-Why|Reviews|From|Owner)|Doc-(Level|Reviews)):'`
   must print the same count (a `Ship-` line in a paragraph apart from the attribution is not read),
   `git log -1 --format='%(trailers:key=Ship-Task,valueonly)'` the slug (matching `^[a-z0-9-]+$`),
   and
   `git log -1 --format='%(trailers:key=Ship-From,valueonly)'` one value matching
   `^((global )?[A-Z]{1,2}-?[0-9]+|request [0-9]{4}-[0-9]{2}-[0-9]{2}|escape [a-z0-9-]+)$` (nothing
   only with no id above); else amend. When `ops/process-check.json` exists, run
   `node ops/process-check.mjs origin/main` at the task's end, so CI is only the backstop (rules:
   the blueprint's `docs/ci.md`).
9. Log: `.agent-runs/<date>-<slug>/log.md` (tier and why, the parent commit (and each nested
   repo's) the task started from, chunks, gate results, finding counts, decisions, and each agent
   started with its id and state: running, done, stopped by limit, resumed or replaced). One row
   per reviewer run in the agent
   ledger and one per task in the run ledger, by each file's header row. `model`, `effort`: what the
   agent was started with. `builder_model`, `builder_effort`: the builder that finished the task,
   blank if none ran. `severe`: accepted findings that would have cost days of wrong values or
   lasting harm if shipped. `fix_caused`: findings aimed at code an earlier fix in the same task
   added. `escape_of`: when the task fixes a bug an earlier review let through, that task's slug,
   whoever found the bug, the owner included; such a task's spec first asks for a test reproducing
   the bug (E2E or a smoke check, else a unit test), run and seen failing before the fix (its output
   in `log.md`), keeps it, and appends a line per bug to `escapes.csv` in the ledger folder, its own
   slug as `fixed_by`, skipping a bug whose `fixed_by` and `what` are already there (append-only;
   columns and stages: the blueprint's `docs/claude-setup.md`). `acceptance-tester`
   rows: `findings` failed and unclear lines, `accepted` confirmed failures and real spec or app
   gaps, `rejected` the rest, `severe` also each accepted failure on a page with numbers, money or
   risk, `fix_caused` 0. `security-reviewer`: `severe` its accepted `critical` and `high` findings.
   The main session saves each reviewer's report in full as `reports/<reviewer>-<round>.md` in the
   run folder. Doc reviews add section 9's rows. The build record (step 3) is finished (an Expected
   check after today becomes a to-do, or an owner step only when it needs the owner's identity or hands, section 4 Steps) and
   committed with the ledgers in the private repo. Update the actions file (section 6).
10. `summarizer` for long logs, check output, crawl reports or pasted server output.

Stopped by a limit, for every agent: a run is not a result, however finished it looks, when it ends
on a usage or rate limit of the agent's own tools or account (the error names usage or a reset
time, or is an API `rate_limit_error`), has a line whose text, after any list marker, emphasis or backtick,
starts `BLOCKED (limit):`, has a `not read` or tool-error line naming such a limit, or lacks,
anywhere in its report (the reply, or the file its prompt named), the line its agent file names
(`Biggest win:`, `Least sure:`, `Unclear:`, `Verdict:` for a challenger compare, `Approaches:` for
a blind step, `Counts:` (or a whole-report `REFUSED:` or `NOT RUN:`) for the acceptance tester,
`Checked:` for the security reviewer; for an agent with none
named, its output is cut off); lines after it do not matter. A 403 or 429 that the tool shows as
the host's own answer is a `not read`, not a stop; a 429 as an API error, or 429s from two
different hosts in a row, is the agent's own limit. After the reset, in the same session and with
that agent's context under about 150k, the main session resumes it with `SendMessage`. Otherwise
(a new session, or past 150k) a fresh agent of the same name and row gets the inputs the stopped
one was started with (step 6 for a reviewer). A fresh builder also gets `log.md`, the partial
report if any, its `left` list and the files with partial edits. A resumed builder is told to
resolve its own copies first. When a builder returns, or stops and is replaced rather than resumed,
and before any builder starts, the main session lists the files in `<r>` (the run folder's
`restore/`, `find <r> -type f`): a copy there is a failed restore that only the main session resolves
(`diff -u <r>/<file>.orig <file>`, then `command cp -f <r>/<file>.orig <file>` and `sha256sum -c`,
or the probe hunk reverted when the diff shows more, or the file kept; both files deleted and why
in `log.md`), never while a builder that may own it runs or waits for a resume; a builder never
restores a copy it did not make. `find <r> -type f` prints nothing before step 8's commit. A fresh reviewer covers the whole scope. On both routes triage and
`reports/<reviewer>-<round>.md` get the partial report with the later one. The stopped run and its
resume or replacement make one agent-ledger row, which counts each finding once (a repeat from the
partial report is not a duplicate). Never a second agent while this rule says resume. `log.md`
records which route was taken.

Usage (the owner's rule, restated 2026-12-04): reaching a limit is fine; losing work is not. Only an
agent cut off by a limit loses work (it is redone, so its usage is spent twice); the main session
stopped by a limit loses nothing and goes on after the reset. Before starting any agent (a
`SendMessage` resume or a
fresh replacement after a stop counts as a start at the agent's full cost; an agent waiting for a
resume is not running), the main session runs
`node "$(readlink -f ~/.claude/commands)/../../tools/usage.mjs" --json`. Each window's check uses
its `pct` as given. When that window's `ageSeconds` is null or over 600 the real value may be
higher: it still counts as given, and never for the weekly ratio. A null window skips only its own
check; no JSON line (logged `usage: unknown (no output)`) skips both, so agents start unchecked, as
in a run with no status line (`claude -p`). `stale` and the top-level `ageSeconds` are for the log
only. The check runs in a reply after the one that writes the
hand-off (the tool waits up to 2 s for the status line's write). Other sessions' running agents (`agentsOther`) go in `log.md` only and are not counted: they show
in `pct` as they spend (the owner, W101, 2026-12-07: "build normally.. then when it gets close to
the 5-hour limit you stop spinning off agents").
5-hour: an agent starts only if the 5-hour `pct` plus the expected cost of this session's own
agents already running plus its own stays under 100. Expected costs, in percent of the 5-hour
window on the Max plan: a builder or builder-heavy chunk 30 (measured 2026-12-04 for a Tier 3 Opus
builder at xhigh; high taken the same until measured); one Opus reviewer 10, a triage 5, any other
agent 10, until measured (the Pro-plan figures were far too low); a drill batch counts as one
reviewer (its runs are sequential and `--resume` keeps the finished ones). Give agents the work
that can finish before 100. So fewer agents run at once as the window fills. Each time an agent
returns, the main session reruns usage.mjs and the check. The main session's own work is never held back by the check; when it will build while the agent
runs, its own build work counts as one more builder (30) in that agent's check, so an agent started
beside it can still finish.
When the next agent does not fit, the main session never ends its run by itself (W101): it writes
the hand-off and keeps working alone until a limit stops it or the agent fits again, rerunning
usage.mjs and the check at each step boundary. Alone it takes, in this order: build work, specs,
the check of a single reviewer's report (step 7), filing, then the next task of the hand-off's plan or the project's to-do list that needs no owner answer,
in its own run folder and its own checkout. While its own agents run, it never edits a file a
running builder's brief lets it edit, nor the checkout a running reviewer reads. It may run its own self-review passes of a branch, each logged in `log.md` as
`self-review: <what>`; they never count as or replace a gate's review, a merged triage or
builder-heavy's drill cases, which wait like any agent, and never appear in `Ship-Reviews:` or the
agent ledger. A fix one finds is part of the change: before the gate's review it is in the range
that review gets; after it, in a Tier 2 or 3 task, it is a logic fix re-reviewed as in step 7 (one
of its fix rounds). Unattended, before it takes that work it schedules `/loop` wakeups of at most an hour (Claude Code
clamps one to 60-3600 s), the last a few minutes after the reset, so a limit that stops it mid-turn
does not end the run. With nothing left it may do alone, it waits without ending the run:
unattended on those wakeups, rerunning usage.mjs and the check at each; attended, it names the
reset time and ends its turn. A wait is not a stop.
Weekly: no throttle; the aim is the window used to 100% by its reset time, never by agents that
would be cut off (the same check). The same check runs on the weekly `pct` before every agent, with
weekly costs: each 5-hour cost times the weekly-to-5-hour ratio (the weekly `pct` rise divided by
the 5-hour `pct` rise over the session's first full window, logged once in `log.md` as
`weekly-ratio: <n> (<plan>)`); the ratio is account-wide, so until this session has measured it, the newest such line for the
current plan in any project's run log (`~/code/<group>/*/.agent-runs/*/log.md`), and with none each
5-hour cost divided by 5 (logged as an assumption). When nothing fits, the main session works alone
as above until the weekly limit stops it; it never stops before it (the owner, W101).
A weekly window far from 100% near its reset is no reason to skip a gate or a review.
Tiers stay as section 1 sets them, and no gate or review is dropped. `log.md` gets `usage: `, the
output's `summary` and the action (`start`, `alone 5h` and `alone weekly`
while the main session works alone)
at the task's first check and when the action changes, never the word "limit" (stops are counted
by it).

Hand-off: the main session rewrites `.agent-runs/handoff.md` (or the path the project's rules name;
git-ignored) in place, with the fields `/wrap` steps 3 and 5 name (the agents running with id,
task, spec path and the files each may edit; while a task follows this file, the line "on resume:
Read `~/.claude/commands/build.md` again"), after the spec (step 3), before each wave of agents,
when an agent returns, after each triage (step 7), after each commit (step 8) and before any wait.
Context (G47 (1)): the main session's context past about 150k costs every later turn. The owner's
auto-compact window of 150k (G47's step; `/autocompact` keeps it per model as
`modelSettings.<model>.autoCompactWindow` in `~/.claude/settings.json`, or a top-level
`autoCompactWindow`) makes Claude Code compact on its own near that size, at whatever point of a
step it is reached; the hand-off, current at each step boundary above, makes that lose nothing.
With neither key set, past about 150k the main session moves its next build chunk to an agent where
one fits, never a small fix or a triage check (step 4).
On resume after a compaction or in a new session it reads that file and compares it with
`git status`, `git submodule foreach --recursive git status --porcelain` and, for each nested repo
that is not a submodule and that the spec or hand-off names (the blueprint's `private/`),
`git -C <folder> status --porcelain`. An agent from an ended session is gone and is redone by a
fresh one (above); for a builder, the files the spec lets it edit are checked for partial edits
first, `<r>` is resolved as above, and the fresh builder is told which files hold partial edits.
A session that resumes a task adds its session line to the build record (step 3) if none has its id.
A task kept in a worktree goes on in one Claude Code made for this session or its agent
(`isolation: worktree`), since the sandbox keeps a worktree another session made read-only. Before
anything, the session saves the old worktree's uncommitted work from its own worktree's root, both
logged:
`git -C <old> diff-index -p --binary HEAD > .agent-runs/<run>/carry/tracked.patch` and
`git -C <old> ls-files -z --others --exclude-standard | tar -C <old> --null -T - -cf .agent-runs/<run>/carry/untracked.tar`.
It stops and logs, carrying nothing by hand, when
`git -C <old> submodule --quiet foreach --recursive git status --porcelain` lists anything, when
`tracked.patch` holds a `Subproject commit` line (`git apply` drops a moved submodule silently),
when an untracked entry ends in `/` (a nested repo), or when an untracked symlink's target leaves
the repo. Otherwise it resets a worktree that is not `<old>` to the task's newest branch, only with
`test "$(git rev-parse --path-format=absolute --git-dir)" != "$(git rev-parse --path-format=absolute --git-common-dir)" && test -z "$(git status --porcelain)" && git reset --hard <branch>`
(a linked worktree, clean; plain `--git-dir` and `--git-common-dir` differ in form in the main
checkout, so both say `--path-format=absolute`), then applies the work from that worktree's root:
`git apply --allow-empty .agent-runs/<run>/carry/tracked.patch` and
`tar -xf .agent-runs/<run>/carry/untracked.tar`, logged; no plain `cp`. For an agent, the session
first does this in its own worktree and commits the carried work there (its branch is then the
task's newest), and the agent's brief gives that same line as the agent's first command. The
hand-off names the task's newest branch and the worktree holding it.

ETA (W62): from the spec (step 3), and at each hand-off rewrite after it, the main session reads
`date` (no guess), estimates the finish from the stages left (from earlier tasks' `eta:` lines in
`.agent-runs/*/log.md` once there are some), logs `eta: <now> <stage> <finish>` (`<stage>`: the one
starting now) and rewrites the run folder's `eta.json`: `task`, `stage`, `finish`
(`date -Iseconds -d '+<n> min'`), `paused` (null, or why: a usage or owner wait; null again at the
first rewrite after the wait ends), `done` (true after its last commit, or when stopped or shelved),
`updated`, `session` ($CLAUDE_CODE_SESSION_ID). Progress notes give the finish once per session,
then whenever it is 15+ min from the last finish they gave, or when a window's `pct` plus the
expected costs of the agents left (usage rule) reaches 100 before the finish; then also that
window's reset time.

## 6. Writing for the owner (the actions file)

The owner decides from the actions file alone, without asking and without opening other docs.
An item asks only what section 4 gives the owner; a judgment call is decided and logged
(section 4, Then), never filed as a question.
Each item, 5-20 lines:
- What it is about and why it came up, with the context the owner may not have.
- Every term explained in plain words; numbers with their units.
- What happens now, and what happens if nothing is done.
- The options, each with its risk; the recommendation and why.
- Exactly what to do or answer (a command block marks every part to replace as
  `<<IN_CAPITALS>>`, with a line before it saying what to replace and where to find it).

The actions file is an index, one line per open item, and each item is its own file in `actions/`
beside it (`<id>.md`; header and limits: the blueprint's `docs/claude-setup.md`, "The owner's
files"). A project not yet migrated keeps its whole-text file under these same rules until its
session runs the migration. Run `build`, then read the index (an owner answer written in an item
since the last build is marked only then), then only the items the work touches; a line marked
"your reply waits" holds an owner answer to act on, and Claude's answer is a line starting
`Claude (<date>):` in the item, also before the item moves to the done file. A new item is a new file, made
with `node <ops>/actions-index.mjs new <index> <kind> <prefix> "<title>"` (the next free id, never
an existing file), a changed one is edited in its file, and nothing is written by hand between the
index markers. After any item edit,
`node <ops>/actions-index.mjs build <index>`, and `check` before each commit: it fails on a stale
index, a bad header, an item over 40 lines or an index over 200. Detail an item cannot hold goes
word for word in `actions/detail/<id>.md`, linked from the item and never needed to decide. Before
shortening, save the item's text in the run folder (`<id>.before-<n>.md`, a new `<n>` each time),
and list the old text's facts, numbers, reasons, conditions, risks, defaults and owner lines
in the run's `log.md` under `Fact list: <id>` (when no task runs, in a
`.agent-runs/<date>-<slug>/log.md` made for the shortening) and check each against the new text;
what is needed to decide stays in the item: split, never cut.

A command step is run first on a throwaway copy, and its expected output comes from that run. The
copy keeps the real repo's git settings, submodules and remote branches, and a run that should fail
is shown failing. A step that can only run on the server says `Not rehearsed: <why>`. When items
with commands were added or changed, or an item was shortened (with no task: once for that
shortening, with its `log.md`): once per task, `code-reviewer-light` with `Mode: actions`, the
file's path and the item ids (for an index, also each such item's file and the files of the open
steps; for a shortened item, its old text (the first saved copy, `<n>` = 1), and the `log.md` path with its
`Fact list: <id>`); one ledger row, reviewer `code-reviewer-light-actions`.

Done items, settled decisions, read comments and answered ideas move to the done file, newest first,
each entry `- <date>: <id> (<title>): ...` with the id right after the date (else `new` can hand it
out again). An indexed item moves with
`node <ops>/actions-index.mjs done <index> <id> "<entry text>"`: its text word for word to
`actions/detail/<id>.md` (kept, and linked from the entry), the entry, the file deleted, a build.
The entry text carries every choice and condition in the item's owner lines (checked like the fact
list above). `done` stops while owner edits wait in the item, including any its first build brings
in from the index (read them, answer with a `Claude (<date>):` line), and for a kind with no done
heading (add it to the done file and `doneHeadings` first); after a stop past the file's delete, run
`build`. Never move or delete an item by hand.

## 7. Setup review (every 10 tasks or every month, whichever comes first)

Read the ledgers, the global view (`node "$T/setup-view.mjs"`, with
`T=$(readlink -f ~/.claude/commands)/../../tools`) and the spend since the last review
(`node "$T/spend-view.mjs" --since <date>`), and the directions check (`node "$T/directions-check.mjs"`; each
failing project gets a step in its actions file). When the project has the process check, also
`node ops/process-check.mjs --audit --reviewed <ledger folder>/process-reviewed.txt` and the
process runs since the last review
(`gh run list --workflow Process --limit 100`). Doc-only tasks (section 9) count toward neither the
10 tasks nor the ratios below; the view leaves out their run-ledger rows (no builder), so their
owner stops are read from the run ledger directly. Triggers:
- A reviewer over 70% rejected in its last 4 runs (noisy), or with no accepted finding of its own in
  its last 3 (redundant): propose going lighter or dropping it. Not for the challenger (section 8),
  nor `back-check` (section 2, step 7), nor `system-review` (dropping it brings back Tier 1's
  per-task review), where finding nothing is the good outcome. For
  `security-reviewer` (a rare, severe class: finding nothing is expected) they never drop it on
  their own: Claude decides whether to keep it, logged (section 4); a proposal to drop `acceptance-tester` gives the E2E tests it added.
- Any escape in trust territory: propose going heavier there (model, effort, or a checklist item).
- `escapes.csv` since the last review: 2 or more in one `stage`: propose a change there; append any
  run-ledger `escape_of` missing there (a row's `slug` and `escape_of` against a line's `fixed_by`
  and `task`). List projects with no Security paths or acceptance file. Of a project's last 5 tasks
  whose `log.md` has an `acceptance:` line other than `none` or `no user tasks`, 2 or more refused,
  not run or not guarded: a fix task for its acceptance setup.
- More than 1 in 5 tasks with `final_tier` above `tier`: propose clearer tier examples or
  trust-territory paths.
- Owner stops rising over 3 reviews: propose standing rules for the repeated kinds.
- A profile "Owner decides" entry wider than section 4's rule, or one Claude decided under that
  rule since the last review: flagged for removal, done in that project's session.
- Builder retries in more than 1 in 3 tasks: propose a stronger builder or smaller chunks.
- A spend pool over 10% of the total: propose how to shrink it, without cutting a review the
  drills have not measured.
- From the logs, report how each loop rule that could let more through was used. Each such rule
  joins this list with its edit (section 2, step 7): tasks on the recoverable route, findings parked
  as no real impact, rounds redesigned for `fix_caused`; doc hunks taken as `wording only` or kept
  below level 3 by an exclusion (section 9; `log.md` lists each with its doc, line and
  reason): count them and look at a sample, and any that changed a number, rule or step is reviewed
  now; doc questions settled without the owner (section 9's "never" list; `log.md` lists each with
  its basis): count doc-review owner stops and check a sample of those settled without the owner;
  `tracked:` and `blocking:` items still open in `doc-reviews.csv` (section 9): count each kind, with
  the oldest's age; edits to this file or a shared agent's text taken as Tier 2 (section 1;
  commits with `Ship-Tier: 2` touching `claude/commands/build.md` or `claude/agents/`): count them
  and read each since the last review; one that changed an item on trigger b's list is an escape
  and gets section 2's steps now.
  Any `escape_of` pointing at one of them: propose removing that rule.
  - `Cut (W8)` (section 9): count; check one cut rule is in its pointed-to text.
  - `Level 0 kind with a value` (section 9): count; check each move.
  - `Section unit` (section 9): count; check one part against the whole file.
  - `Doc paths`: files only the default set has (not level 0, no drills): level 1-3 hunks reviewed.
  - `Source copy` (section 9): count; for one, find its quote in the committed file.
  - `Third round (G34)` (section 2, step 6): count; for one, compare each fix with its report.
  - The A90 trims (2026-12-07): Tier 1 tasks with no per-task review, Tier 3 tasks with
    `adversarial: none (b only)`, level 3 doc reviews without examples or source, fix-only
    re-reviews, tools taken as Tier 1. Each is logged where it applies (`adversarial: none`,
    `L3 skipped:`, `re-review: fixes only`, `tier 1: tool <file> reads and reports`); count each.
    An accepted finding in a trimmed task, from the weekly system review (section 10) or anyone,
    goes into `escapes.csv` as an `escape_of` it when accepted (`fixed_by` pending), not when fixed.
    On the first one rated `severe`, the session appends `<date> <trim> <slug>` to
    `<ledger folder>/trims-off.txt` (`<trim>` one of `tier1-no-review`, `adversarial-none`,
    `l3-skip`, `re-review-fixes-only`, `tools-tier1`); section 5 step 2 reads that file and the trim
    it names is off from the next task on. Off means the rule before A90: Tier 1 gets
    `code-reviewer-light` (+ `ux-reviewer`, `acceptance-tester` if visible); every Tier 3 gets the
    adversarial pass and triage; level 3 always adds examples and source; re-reviews check the whole
    change; blueprint tools are Tier 2. Only a back-check, at a setup review, removes the line. A project adopts
    `reviews.1 = []` and `reviews.3 = ["code-reviewer"]` in `ops/process-check.json` in a push
    holding no Tier 1 or Tier 3 task (the check judges a config change by the old and new config).
- Doc commits since the last review and after adoption, on the profile's doc paths, by task
  (`Ship-Task`): each task whose last commit before its push has no `Doc-Level:`, and each doc
  commit with no task, is looked at; a hunk at doc level 1-3 in it is reviewed now (section 9).
- `--audit` shows an open task: run its missing review. Its `unclaimed` commits have no task to
  close, and closing one would need a history rewrite: look at each `unreviewed` one, then add its
  sha to that file; only `unreviewed` above 0 is open. Log the count of red process runs; none at all
  despite pushes: the check may have gone quiet, so look at the workflow.

Each proposal is Claude's call (section 4), logged with its numbers: one about a project's own
setup (its profile, models, paths) in that project's assumptions file, its work in that project's
session; one about the shared setup (this loop, the agents, the tools, the class table) in
`$B/private/global-actions-done.md`, its work an item in `$B/private/global-actions.md` (section 1),
never in a project's file. Read that file at the start of each setup review. A `claude/` change lands
at the owner's merge (section 4 Steps), a profile change by the project session; the profile's "Setup changes" records the date and
the reason. A lesson
that holds for every project goes to the blueprint. A proposal about a project's own setup may
rest on evidence from other projects (acceptance only hints; drill scores are the basis for
comparing models), but is decided per project, logged in each affected project's assumptions file, against
its risk class: never below its class table. A change to the class table itself is a blueprint
change, landing at the owner's merge like any other.

Drills measure what reviews miss (commands, cases, limits: the blueprint's `docs/claude-setup.md`).
- A batch runs only when the setup changed, since a rerun on an unchanged setup mostly measures
  chance: a reviewer's text (its file or the profile's domain checklist), model or effort changed,
  or what code reviewers get changed (section 2, step 7), or the view prints
  `model version moved since the batch of <date>`. It uses all the reviewer's active cases at the
  profile's models and efforts; other settings only for a named comparison. No calendar batches. Run
  a comparison twice only when a decision rests on a small gap.
- A bug that got past review becomes a new case at the setup review, when a good one can be made from
  it. The view then reads `batch incomplete` until the reviewer's next batch covers it.
- `builder-heavy` writes the cases. The main session never opens them and reads only counts. Never
  tune a reviewer's text to a case; a case seen while editing an agent is retired.
- A batch is one owner command in the actions file, because a session's sandbox refuses the network
  it needs. If `drill.mjs probe` ever exits 0 from a session, that session may run the same command;
  nothing else changes.
- Done only when the view prints `current, scored N of N` for the reviewer and no
  `model version moved` line: a batch for its own text and the domain checklist at the profile's
  model and effort, covering its active cases. A later comparison cannot reopen it. Until then the
  item stays in the actions file and reports keep the view's line under Open issues. A command
  written is not a batch run. `model version not checked` (no agent run on that model to compare) is
  information only.
- `context changed since the batch of <date>` (the rest of the profile or the rules moved) is
  information only: no item, no Open issue, unless the setup review judges that the edit changes
  what reviewers look for. Then it raises a batch item, with the reason, done when a full batch at
  the new context clears that line (the view already reads `current` before it runs).

## 8. The challenger (direction, not code)

Runs when the owner asks; at most once at the start of a stage or phase; and in every Tier 3 task
that adds or replaces a design (a new part of this loop, a new agent, a new subsystem, a new data or
integrity format), not one that fixes, rehearses or extends an existing design: blind before the plan
is written, compare once it is drafted, before the plan review. Never per routine change. Two
steps of one agent: start it with `Step: blind`, the goal and the constraints only (not the current
design); when it returns, continue the same agent with `Step: compare` and the design to read. The
main session judges the verdict: what changes a requirement or what the owner gets goes to the owner
through the actions file (section 4, row 5b), a technical direction is Claude's call, logged, and
ideas go to the backlog.

Evaluation: one agent-ledger row per run, reviewer `challenger`: `findings` the approaches
proposed; `accepted` 1 if the run changed a decision, or gave a new reason that settled one (a
well-argued "stay the course" counts), else 0; `rejected` the rest. Its value is irregular, so the
noisy and redundant triggers do not apply and time without a run says nothing. After every 6 runs,
the setup review reports how many of them had `accepted` 1 and the main session's opinion; with none
in 6 Claude decides whether to keep it, logged with the counts (section 4); dropping or lightening
it is a setup change (section 7).

## 9. Doc review

Builders, tests and reference implementations are all written from the docs, so a wrong rule in a
doc passes every test. Doc review checks doc text by its content, apart from tiers: in any work,
Tier 0 included, every changed doc hunk at doc level 1-3 is reviewed ("When"), from adoption (top
of this file). A doc is a file the profile's doc paths ("Doc levels") select under
`git --glob-pathspecs` (every command, with `-c core.quotePath=false` as in section 1 wherever it
lists or diffs paths, so a non-ASCII path is not quoted and missed; `log.md` at first use:
`Doc paths: glob <n> files, default <m>`); a generated file it excludes is reviewed through its
sources. The doc reviewers are generic; the profile's "Doc levels" and "Doc review focus" say what
matters in the project.

**Levels** ("doc level 0-3", L0-L3 in logs; never D0-D3, which are stage names). Each changed hunk
is leveled by its content, and the highest hunk sets the change's level. The profile's floor and
paths only raise a level, never lower it. A profile edit, in any section, that narrows doc review
by its effect (a doc file or path dropped, a lower floor or level, a new exclusion, a section unit
set or made smaller, a doc reviewer dropped or its model or effort lowered, a focus point dropped or
weakened; in doubt, it narrows) is a level 3 hunk, on the doc paths or not, and a setup edit with a
back-check (section 2, step 7); until it lands, hunks are leveled by the profile as it was. A path
edit is judged by the files the old and new paths select
(`git [--glob-pathspecs] ls-files --recurse-submodules -- <paths>`, with and without
`--glob-pathspecs`), on the working tree and on the base tree (`GIT_INDEX_FILE=<scratch file> git read-tree <base>`, then
the same `ls-files` with that `GIT_INDEX_FILE`, never a bare `git read-tree`; inside each submodule
the same with a second scratch index (absolute paths for both) and `git -C <sub> read-tree` of
`<base>:<sub>`, pathspecs relative to `<sub>` and `<sub>/` put in front of its output): a file
dropped either way, on either tree, narrows, except a rename (`git diff -M <base>`) whose new name
the new paths select, and both lists empty is a doubt (it narrows). Doubt goes up. `log.md` records
each hunk's level and the criterion that decided it.
- Level 3: the hunk adds or changes a number (a value something is computed, decided or checked
  with; not an id, a version or a record's date), formula, definition, threshold, tolerance, default,
  method, worked example or expected value; a money, tax or legal rule the app applies (not a
  license notice); an integrity-format or data-check rule; anything code or a reference
  implementation computes from or tests are written from. In any doc, the requirements, `CLAUDE.md`
  and the glossary included. A value restated with a pointer to the doc that sets it (`as in <doc>`)
  is at least level 1, and `doc-reviewer-consistency` checks that it matches that doc exactly;
  restated without a pointer, it counts in full.
- Level 2: a rule agents or builders follow; a feature or page described; a contract between parts
  (an API, a plug-in); the decisions log; restore, rollback, migration and key-handling steps (they
  are followed only once the harm is done).
- Level 1: other steps people or agents follow (setup, runbooks, troubleshooting); help text without
  definitions.
- Level 0: notes, logs (not the decisions log), ledgers, the backlog, run folders, work logs, build records, the
  assumptions file (section 4), actions files (they keep
  `Mode: actions`, section 6); a wording-only hunk (no number, rule, step or meaning changed).
  These files stay level 0 whatever they state, unless "Doc levels" names that file or a section of
  it for review at level 1-3 (then leveled by content; a pattern or folder merely holding it
  does not count); a fact or value to build from moves first to its governing doc (`log.md`:
  `Level 0 kind with a value: <file>:<line> -> <doc>`).

**Reviewers**, one agent each, started in one message (parallel). Each is its own ledger name, so
section 7's noisy and redundant triggers apply to each.

| Doc level | Agents |
|---|---|
| 1 | `doc-reviewer-consistency` |
| 2 | `doc-reviewer-consistency`, `doc-reviewer-clarity` |
| 3 | `doc-reviewer-consistency`, `doc-reviewer-adversarial`; + `doc-reviewer-examples` when a level 3 hunk changes what a value is or how it is computed or checked (a number, formula, method, rounding, unit, bound, worked example or expected value, or a rule or condition a typical case can be run through: a refusal, eligibility, threshold; in doubt, it runs); + `doc-reviewer-source` when one rests on an outside authority (a law, standard, paper, provider or protocol doc, or a claim about what a tool, library or provider does; a tax or legal rule counts; in doubt, it runs); `log.md`: `L3 skipped: examples\|source <why>` |

`doc-reviewer-derive` is on trial: it runs only in doc drills until a drill shows it catches planted
mistakes the level 3 set misses (then a setup change adds it to level 3 for formula and method
hunks; otherwise it is dropped). A doc drill never gates anything; it runs once before a project's
first catch-up when possible, in the session, on a throwaway clone. `builder-heavy` plants about 12
mistakes in 3-4 of its level 3 docs, replacing the text in the doc, in every restatement and in the
code and tests built from it (at least 4 wrong but consistent rules with their examples changed to
match, plus boundary flips and ambiguities), and writes the derive arm's questions; the level 3 set
and the derive arm run on the clone; `builder-heavy` scores them; the main session reads only the
counts. The clone lies outside the repo; each drill prompt gives only the clone's absolute path, says
to read and search nothing outside it, and never says it is a drill.

A doc inside a submodule is diffed there (`git -C <sub>`, doc paths relative to it), between ends
read from the parent: for a range `<old>..<new>`, `git rev-parse <old>:<sub>` and `<new>:<sub>`
(no old id: a new submodule, each doc whole); on the working tree,
`git -C <sub> diff <old id> -- <doc paths>`, the old id from `<base>:<sub>`, `<base>` the parent
commit the task started from (`log.md` records it at the task's start). Its adoption boundary
is the submodule commit the adoption commit's pointer records. On the working tree the parent and
each submodule with doc paths add their untracked doc files, each whole
(`git [-C <sub>] ls-files --others --exclude-standard -- <doc paths>`). Doc reviewers get the
commit range (or the working tree; for a submodule doc, the submodule's ends and `git -C <sub>`),
the doc paths with each hunk's level, the sections in scope, the untracked doc files, and the spec
path inside a task; `doc-reviewer-examples` and `doc-reviewer-clarity` get
`git diff <range> -- <doc paths>` (run the same way) instead of the range, which may hold code.
The scope is the changed hunks and the sections they touch; a doc without headings is in scope
whole, or by its section unit once a `doc-reviews.csv` row covers it whole (set in "Doc levels";
default for JSON under "Texts and time":
top-level keys, changed when the value differs between the two ends per language file, from
`git show` of both, parsed, not hunk headers; `log.md`: `Section unit: <file> by <unit>`); in an
append-only log (the decisions log), only its new entries,
and a past entry found wrong is corrected by a new entry, never edited. Each reviewer reads the
whole doc as context, and a finding is in scope when either side of it touches the scope. Two or
more ran: `triage` with `Mode: docs`; one: the main session checks its findings against the docs
itself. A hunk that triage (or that one reviewer) puts at a higher level gets that level's missing
agents before the review counts. A run's scope holds at most about 4,000 words: a larger one is
split by sections into parts, each reviewed on its own, and a doc split this way then gets one
whole-doc `doc-reviewer-consistency` run. Words are summed over every file in scope, each language's
file included; text in a language written without spaces counts the words of the same key in the
base language (the one the others are translated from), and text with no such key one word per
character. A run that hits its finding limit may have stopped short: after the fixes it reruns on
the same scope. A part where a run hits a limit twice is split again; a part that cannot be split
counts as reviewed once a rerun after fixes stays under every limit; still at a limit after the
second fix round, its unfixed findings become blocking open items. Models and efforts: section 3.

**When.**
- Doc-only work is its own task: a run folder and `log.md`; its commits carry `Ship-Task: <slug>`
  and `Ship-Tier: 0`; a build record (section 5 steps 3 and 9) starts with the folder, `log.md`'s
  first line its trigger. A task's doc hunks are reviewed together once, however many commits carry
  them: before push, and before the first commit carrying text a builder in the task builds from.
- Inside a Tier 1-3 task, doc hunks join step 6's batch, one triage for all.
- Before building (section 5, step 3): text at doc level 2-3 the spec rests on that changed after
  adoption, and every level 3 section the spec computes from, must be reviewed (below).
  Not reviewed: changed text is reviewed first (or in the batch, when this task writes it); for an
  older level 3 section, its doc's catch-up task moves to the front. A blocking item open: the task
  waits on it and goes on with everything else (section 4). A tracked one: it builds on the
  conservative reading the doc records.
- Reviewed-docs record: `doc-reviews.csv` in the ledger folder, one row per doc reviewed, written
  after the commit carrying the reviewed text: `date,path,sha,level,modes,scope,open`. `sha`: that
  commit, in the repo that holds the doc (a submodule's own commit for a doc inside it); `modes`: the agents that ran; `scope`: `whole`, or heading slugs (as GitHub makes them)
  separated by `;`; `open`: the items left, separated by `;`, else empty. `scope` and `open` are
  always quoted. A section is reviewed when a row at its level or higher covers it with nothing
  blocking open and no later commit changed it without a row of its own; once an open item is
  settled, a new row for that scope closes it. A doc is reviewed when all its sections are.
- Open items, each prefixed in `open`: `blocking:` (an owner item 1-4 below, readings not yet
  computed, a finding still unfixed after the last fix round, changed lines not re-reviewed) or
  `tracked:` (a level 3 claim whose source was not read, a reference check only the owner can run).
  A tracked item takes the conservative reading (by the profile's domain checklist and worst
  failure), written into the doc as assumed. A task's tracked items become one action step (item 5
  below: the owner checks them, or saves a copy of the source as Sources says), and its report lists
  them under Open issues. A tracked check that later disagrees: the doc is fixed, and the code built
  from it becomes a code task with `escape_of` (section 5, step 9).
- Catch-up (text from before adoption): one task per doc, or per group of small related docs, scope
  `whole`, in parts as above. Order: docs that code or the reference implementation computes from,
  then other level 3 docs, then level 2. Slugs start `doc-catchup-`,
  and each log keeps the running count of agent runs; past about 300 runs per project the catch-up
  goes on, and each task's report gives the count under Open issues. Findings about code already
  built from the old text become code tasks at their usual tiers.

**Sources.** For each `read:` URL that an accepted finding, or a `Checked:` line confirming a level
3 claim, rests on, the main session searches the page's raw text for the quote; no model reads the
page again. It fetches with `curl` (declaring the host in the call's `allowed_domains` where the
sandbox needs it), turns a PDF into text with `pdftotext` when installed, removes HTML tags, and in
page and quote decodes HTML entities, applies Unicode NFKC, maps curly quotes and dashes to ASCII,
joins words hyphenated across line breaks and collapses whitespace, then runs a fixed-string `grep`;
it reads only found or not found. A page it cannot fetch or turn into text (after curl, the page
crawler or Playwright where the session has one), or a quote not found, counts as not read; a host
only the sandbox blocks is a setup item (section 4, Steps), not an owner step. A saved copy counts
only for a page unreadable live: `sources/<file>` in the private repo the profile's Paths name
(none: no copy counts), headed `saved <date> from <url>` as cited (a PDF: in `<file>.source`), once
the owner's answer to the tracked step says they saved it from that URL (`log.md`:
`Source copy: <file> saved <date>; owner: "<answer>"`); at each use, in `git -C <private repo>`,
`log --format=%h -- sources/<file> [sources/<file>.source]` prints exactly one commit,
`status --porcelain` on them nothing, each exits 0, and `log --diff-filter=A --format=%cs` a date
(else not read). Its date: the earlier of that and the header's; searched like a page, it confirms
no claim dated later, a later year or version, or current behavior (an ask). Claude never writes
under `sources/`. A quote not found on a fetched page is also logged as that reviewer's fault. A
level 3 claim in scope that the source reviewer's `Checked:` omits (when it ran) counts as not read. A level 3
claim left not read is never confirmed; it is tracked (When). A `doc-reviewer-source` run stopped by
a limit (section 5, "Stopped by a limit") is resumed or replaced first, and the claims a run marked
`blocked` or `not reached` are rerun once (after the reset if a limit is near) before any of them is
tracked; only a finished run that read nothing then counts as not run, so its claims are tracked,
and the blueprint's global actions file gets an item with the cause (section 1). A task's
`No outside example:` lines (from `doc-reviewer-examples`) go into `log.md`; those a reference tool
only the owner runs could give a value for join the task's action step (item 5 below), the rest go
to the project's to-do list.

**Fixes.** The main session edits the docs. Every doc hunk changed after the batch, fixes included
(by a doc or code fix round, or the text the compute step writes), is leveled again by its content;
at level 1-3 its changed lines are re-reviewed by the agent that found it, if any, plus its new
level's full set. At most 2 fix rounds; the second round's changed lines still get that re-review, a
review and not a third round. Findings mostly ambiguities in text this task's fixes added: the next
fix round (else the next task there) cuts it to pointers, a rule the pointed-to text lacks kept as
one sentence; a cut hunk is leveled by what it removes (never wording only), its re-review, given
the removed lines, the pointed-to section and the main session's list of the facts they hold (one
line each, per shortening-list item below), returns per fact `found: <path:line>` quoting it, or
`missing` (the main session greps each quote at its path:line; not there: `missing`) (restored as
one sentence in that round; after the last, the row's `open` holds `blocking: cut rule missing`;
`log.md`: `Cut (W8): <doc> <section>; findings left <n>; kept <n>; missing <n>`). Still open, or the
reviewers disagree on what is right: `builder-heavy` (Tier 3 row) computes both readings on
synthetic cases in the run folder, and in the reference tool the profile names when the session can
run it. The reading that matches the reference tool, or else the conservative one (by the profile's
domain checklist and worst failure), is taken and recorded as assumed. A reference tool the session
cannot run: the conservative reading is taken and the check is tracked (When). A finding still
unfixed after that, including one the re-review of the last fix round's or the compute step's text
finds, is open as blocking; there is no third round: the next doc task on that scope takes it with
its own two rounds (not trigger e). Changed lines at level 1-3 that no re-review has read never
count as reviewed: until one has, the row's `open` holds `blocking: not re-reviewed`. A difference
reaches the owner only through the list below, stated as its effect in user terms (for example
"Sharpe 0.82 against 0.79 on the sample"), never as math. Any shortening of a doc's text first lists
its facts, numbers, reasons, conditions, risks, defaults and owner lines, each checked against the
new text (section 6).

**The owner decides only:**
1. A finding that would change what the owner gets (section 4), or a doc that contradicts the
   requirements on that where no source decides which is right (a technical one: the Fixes step). A
   correction that makes a requirement match its source, the reference tool, or another requirement
   that a dated decisions-log entry, the current stage file or an owner answer names as the current
   side, is a doc fix, with a decisions-log entry and one line per doc in the actions file's work
   log (section F; information, no action). Two requirements differing on what the owner gets,
   with nothing naming the current side: this item.
2. A choice on the profile's "Owner decides" list (within section 4's rule) that nothing settles (a source, a standing rule
   such as "as the reference tool does", an earlier answer). Where an entry within section 4's
   rule names what settles it ("the owner's tax cases"), it wins over the "never" list below; a
   wider entry is flagged by the setup review.
3. The targets a pre-registration commits to (its formulas and thresholds are Claude's, section 4
   5c, logged and frozen once registered), or another want the project's rules have the owner
   approve; and any change to something the owner approved or that was registered.
4. A difference left after the Fixes step that changes a number the user sees, is on the
   profile's list, and changes what the owner gets (section 4; another computed value is 5c).
5. An external check only the owner can run (a golden value from a tool behind their account, a
   source the session could not read): an action step (section 6), not a decision.

Never the owner otherwise: whether a rule or formula is right, a convention with a standard or a
read source, wording (except an instruction users act on, such as an alert telling them to trade,
when the profile's list covers what it is about), consistency, an edge case with a conservative
handling (taken and recorded as assumed). Docs keep records of settled decisions and hold no open
owner questions; those go to the actions file. Each assumption states its basis:
`source: <citation>`, `reference tool: <doc>`, `owner: <date>` or `choice: <reason>`.

**Records.**
- Trailers, in the paragraph with the attribution, where `Ship-Reviews:` goes (section 5, step 8):
  `Doc-Level: <0-3>` (the task's highest level; 0 when every hunk that would need review was taken
  as wording only) and `Doc-Reviews: <agents that ran, and triage if it ran>`, adding
  `wording only` when a hunk was taken as such.
- One agent-ledger row per agent run, reviewer the agent's name, `tier` 0 for doc-only work, else
  the task's tier. A doc-only task also gets a run-ledger row at tier 0, with its `owner_stops`. One
  `doc-reviews.csv` row per doc reviewed.
- `log.md`: each hunk's level and its criterion (naming any exclusion that kept it below level 3),
  every `not read` source and quote not found, each hunk taken as wording only with its doc and
  line, and each question settled without the owner with its basis.

## 10. Weekly system review (A90)

Once a week per project with code changed that week (the first session after the weekly reset that
has room for one agent by section 5's usage rule; a week skipped is logged; over 14 days, section 5
step 2 runs it first; the blueprint counts as a project, at class A's `code-reviewer` row),
the main session checks the whole system from beginning to end, instead of reviewing every small
change on its own:
1. Full CHECKS, the full E2E suite when the profile names one, and the page crawler on every page.
2. One `code-reviewer` at the profile's `code-reviewer` row. Range: from the sha on the last line
   of `<ledger folder>/system-review.txt` (committed; with no file, the session first writes `<date> <sha>`
   there: the last `origin/main` commit whose `Ship-Reviews` names `code-reviewer-light`, else
   `origin/main` 7 days back) to `origin/main`, and in each submodule and nested repo between the ids those two parent
   commits record (section 1's form). Its change: the commits of Tier 0 and 1 tasks (`Ship-Tier: 0`
   or `1`) and any commit with no `Ship-Task`, with the full range for context. The reviewer is also
   asked, for each Tier 1 task in the range, whether section 1 puts it at Tier 2 or higher; a yes is
   a `severe` finding and an escape (section 7). It is told to read the parts that changed together and look for what
   breaks between them: a caller and its callee out of step, a page and its data, a job and its
   schedule, a script and its install line. At most 12 findings, `severe` marked. Tier 2 and 3
   tasks' own reviews are not redone; it reads their code only where a Tier 0 or 1 change touches it.
3. Pages changed by Tier 1 tasks since the last review: one `ux-reviewer` batch (and `trust-reviewer` for pages in
   trust territory) as section 5, step 6 sends them.
4. `acceptance-tester` on the profile's core user tasks and the user tasks of each Tier 1 spec in
   the range, when it names an acceptance file.
5. Findings take section 5's triage, fixed as a normal task at the tier of the fix. A finding in a
   change that had no per-task review is logged as an escape of it (section 7's A90 line).
Log: `.agent-runs/<date>-system-review/log.md` with the range, the gates' results and the counts;
one agent-ledger row per reviewer (step 2: reviewer `system-review`, `tier` 1), one run-ledger row
at tier 0; the run appends `<date> <origin/main sha>` to `system-review.txt`.
