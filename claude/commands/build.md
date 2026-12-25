---
description: Build, check, review, triage and fix one task autonomously (projects with docs/agents.md); report once at the end
argument-hint: <what to build or change>
---

Task: $ARGUMENTS

After a compaction this file comes back cut at about 5,000 tokens, or not at all (Claude Code keeps
only the start of a command, within a budget shared by all of them): before the next step, Read
`~/.claude/commands/build.md` again from the section the cut copy stops in to the end of the file
(all of it if no copy came back).

Sections 2 and 7-10 and the worktree carry procedure are parts, kept word for word in `build-parts/`
beside this file; each heading marked (part) below, and section 5's step 4 and Hand-off (worktrees),
says when to read its part. Read a part whole (the Read tool, or `cat` where Read cannot open it, as
in the VM) when its case comes up and its text is not in this context (after a compaction it is
not). A part read for the task in progress is read again after a compaction or on resume, before the
task's next step; the hand-off's re-read line names it. In a rule about editing, reviewing or
auditing the loop (here or in a part), "this file" means build.md with every part, and a path
`claude/commands/build.md` in such a rule or check includes `claude/commands/build-parts/`; for
reading, it is this core, and each part as its heading says. A draft (`SHIP_MD=<draft>`) has a full
`build-parts/` copy beside it, every part edited or not.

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

## 2. (part) Tier 3 handling

Word for word in `build-parts/2-tier3.txt` beside this file (`~/.claude/commands/build-parts/2-tier3.txt`):
read it whole with the Read tool, or `cat` where Read cannot open it, as in the VM.
Read it before the first step of a Tier 3 task or of one on the recoverable route (the end of that
part), before any setup edit (its step 7: this file, a shared agent's text, the profile's domain
checklist, a profile edit narrowing doc review, a tools edit at trigger b; section 1 quotes its step
7), before a third fix round (its step 6), and when this file, a part or an agent's or command's
text sends you to section 2.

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
   - Parallel builders. At the same time: parts that need nothing from each other and share no file
     (language files (message catalogs), lockfiles and migration numbers are done first, or by the main
     session at landing) and no database, dev server or fixed port outside the sandbox that a running
     builder or review uses. During a review, in any tier: a part that builds on the one in review, once that one is
     back with CHECKS passing and what the next part uses from it is unlikely to change; if wrong it
     costs redone work, never unreviewed code. One by one: anything else shared, an unsettled design,
     a part shorter than its setup, or one that edits, or whose CHECKS need, a submodule, nested repo
     or ignored file a copy lacks. Parts started together each get a copy; a part started alone may
     use the main checkout when no reviewer reads it. Before the first copy read "Builders in their
     own copies" in `build-parts/5-worktree-carry.txt`. Each brief names that builder's own scratch
     folder by absolute path, `<run folder>/scratch-<A|B|...>`. `log.md`: `parallel: <parts>` or
     `one by one: <why>`, and per part the times started, back, landed, committed.
   - An agent that will run a long job (a rehearsal) is started in the background. It runs the job
     with `run_in_background`, ends its turn and wakes on the exit notice. Never poll a log: each
     poll re-reads the whole context.
   - Finished agents are stopped (W105): an agent's part is over when no resume is left for it: a
     builder once its task's review and fix rounds are closed (the commit or report step; one in its own
     copy: before its landing, its later fixes go to the main session or a fresh builder), a reviewer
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

Usage: the rule is the global rules' "Usage" line (the 5-hour line at 95%, the weekly line, their
exceptions); this is only how `/build` applies it. An agent cut off by a limit loses work (it is
redone, so its usage is spent twice); the main session stopped by a limit loses nothing and goes on
after the reset. Before starting any agent (a `SendMessage` resume or a fresh replacement after a
stop counts as a start; an agent waiting for a resume is not running), the main session runs
`node "$(readlink -f ~/.claude/commands)/../../tools/usage.mjs" --json`. Each window's check uses
its `pct` as given. When that window's `ageSeconds` is null or over 600 the real value may be
higher: it still counts as given (weekly: from 90% such a reading counts as 95%, and one over 6 hours
old or of unknown age never as more, nor for the pacing line). A null window skips only its own
check; no JSON line (logged `usage: unknown (no output)`) skips both, so agents start unchecked, as
in a run with no status line (`claude -p`). `stale` and the top-level `ageSeconds` are for the log
only. The check runs in a reply after the one that writes the
hand-off (the tool waits up to 2 s for the status line's write). Other sessions' running agents
(`agentsOther`) go in `log.md` only, they show in `pct` as they spend; from 95% weekly they count (below).
While agents run, it reruns usage.mjs whenever one returns and at least every 10 minutes (a
background `sleep 600` wakes it).
5-hour: under 95% agents start freely. From 95% none starts (the slug gate refuses it): each running
one is told with `SendMessage` to finish the small step it is on, start no other, and report what is
done, what is left and which files hold partial edits; the hand-off names it, and the main session
does only light work until they return.
From 95%, with no agent running, the main session never ends its run by itself (W101): it writes
the hand-off and keeps working alone until a limit stops it or the window resets, rerunning
usage.mjs and the check at each step boundary. Alone it takes, in this order: build work, specs,
the check of a single reviewer's report (step 7), filing, then the next task of the hand-off's plan or the project's to-do list that needs no owner answer,
in its own run folder and its own checkout. While its own agents run, it never edits a file a
running builder's brief lets it edit in the same checkout, nor the checkout a running reviewer reads. It may run its own self-review passes of a branch, each logged in `log.md` as
`self-review: <what>`; they never count as or replace a gate's review, a merged triage or
builder-heavy's drill cases, which wait like any agent, and never appear in `Ship-Reviews:` or the
agent ledger. A fix one finds is part of the change: before the gate's review it is in the range
that review gets; after it, in a Tier 2 or 3 task, it is a logic fix re-reviewed as in step 7 (one
of its fix rounds). Unattended, before it takes that work it schedules `/loop` wakeups of at most an hour (Claude Code
clamps one to 60-3600 s), the last a few minutes after the reset, so a limit that stops it mid-turn
does not end the run. With nothing left it may do alone, it waits without ending the run:
unattended on those wakeups, rerunning usage.mjs and the check at each; attended, it names the
reset time and ends its turn. A wait is not a stop.
Weekly, stopping safely (always on, in the last 24 hours too): from 95% a new agent only while at most
2 then run on the machine, all sessions together, no Workflow, and the main session commits what is
finished and updates the hand-off; from 98% none starts, the running ones hand in what they have, a
wake is booked for just after the reset, then the main session works alone (more than 24 hours before
the reset the pacing line below holds instead). The slug gate counts and refuses; on a machine where
it leaves a note, sessions and agents are told once at each line.
Weekly, pacing: the line at a given time is min(85, 15 + 100 x share), `share` the part of the 7 days before
the weekly window's `resetsAt` already gone; none in the last 24 hours before it, nor while a dated
exception in the global rules holds. At or over the line, the run says so in one line, writes the
hand-off and waits, or goes on at once when the owner says to go past it for this task
(`log.md`: `Weekly line: owner says past, "<their words>"`, which the slug gate reads; never written otherwise). This wins
over the 5-hour text's work alone; agents already running finish. It works out when the line passes
`pct` (or when the last 24 hours start, if that is sooner): unattended it sets one wakeup for then
(a one-time CronCreate), not hourly ones; attended it names the time and ends its turn. A wait is
not a stop. A review or gate waits with it,
never skipped. Under the line, or with none, the weekly
window is no reason to skip a gate or a review: from 95% they wait for a free place, or for the reset.
Tiers stay as section 1 sets them, and no gate or review is dropped. `log.md` gets `usage: `, the
output's `summary` and the action (`start`, `alone 5h` while the main session works alone, `wait weekly`)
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
A task kept in a worktree: before anything else, read `build-parts/5-worktree-carry.txt` beside this
file (`~/.claude/commands/build-parts/5-worktree-carry.txt`) whole and follow it.

ETA (W62): from the spec (step 3), and at each hand-off rewrite after it, the main session reads
`date` (no guess), estimates the finish from the stages left (from earlier tasks' `eta:` lines in
`.agent-runs/*/log.md` once there are some), logs `eta: <now> <stage> <finish>` (`<stage>`: the one
starting now) and rewrites the run folder's `eta.json`: `task`, `stage`, `finish`
(`date -Iseconds -d '+<n> min'`), `paused` (null, or why: a usage or owner wait; null again at the
first rewrite after the wait ends), `done` (true after its last commit, or when stopped or shelved),
`updated`, `session` ($CLAUDE_CODE_SESSION_ID). Progress notes give the finish once per session,
then whenever it is 15+ min from the last finish they gave, or when the 5-hour window reaches
95% before the finish; then also its reset time.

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
- In a step item, every numbered step is a paste-ready command block with its "Expected:" output,
  never "as usual", "back up X" or a file to write by hand; a step with nothing to paste (a click in
  an app, closing a window) is marked `(no command)`.

A new idea is a step too, at the place its priority gives it, never in a backlog file or a "New
ideas" section: the global rules' table, row "New ideas", says what it holds.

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

## 7. (part) Setup review

Word for word in `build-parts/7-setup-review.txt` beside this file (`~/.claude/commands/build-parts/7-setup-review.txt`):
read it whole with the Read tool, or `cat` where Read cannot open it, as in the VM.
Read it at a setup review (every 10 tasks or every month, whichever comes first), before any drill
batch or after an edit to a reviewer's text, the profile's domain checklist or what code reviewers
get (a batch is due), when `trims-off.txt` names a trim (section 5, step 2), when a finding in a
task taken under an A90 trim is accepted (its `escapes.csv` line and `trims-off.txt`, section 7's
A90 line), and when this file, a part or an agent's or command's text sends you to section 7.

## 8. (part) The challenger

Word for word in `build-parts/8-challenger.txt` beside this file (`~/.claude/commands/build-parts/8-challenger.txt`):
read it whole with the Read tool, or `cat` where Read cannot open it, as in the VM.
Read it when the global "Second opinion" rule says to run the challenger, when the owner asks for
one, and when this file, a part or an agent's or command's text sends you to section 8.
Before the first `builder` or `builder-heavy` of a task, its `log.md` holds one of these lines (the
slug gate refuses the builder without it): `Challenger: blind done`, `Challenger: ran, <verdict>`,
`Challenger: not needed, <reason>` or `Challenger: not challenged, <usage or error>`. `blind done`
becomes `ran, <verdict>` after the compare, before the first build chunk. `not challenged` covers
only work done until agents can start again: then the challenger runs before the next builder and
the line is replaced. The final report repeats the line.

## 9. (part) Doc review

Word for word in `build-parts/9-doc-review.txt` beside this file (`~/.claude/commands/build-parts/9-doc-review.txt`):
read it whole with the Read tool, or `cat` where Read cannot open it, as in the VM.
Read it before starting a doc reviewer or a triage with `Mode: docs` in a project that has adopted
it or where the owner or a rule asks for a doc review (a `/brief` doc review included); in a project
that has adopted it (top of this file), also before any work that changes a file on the profile's
doc paths (Tier 0 included), at the spec when it rests on doc text (section 5, step 3), and when
this file, a part or an agent's or command's text sends you to section 9.

## 10. (part) Weekly system review (A90)

Word for word in `build-parts/10-system-review.txt` beside this file (`~/.claude/commands/build-parts/10-system-review.txt`):
read it whole with the Read tool, or `cat` where Read cannot open it, as in the VM.
Read it when the weekly system review is due (section 5, step 2, or the first session after the
weekly reset with code changed that week), and when this file, a part or an agent's or command's
text sends you to section 10.
