# EA6: Updates reach the box only after a passing CI run

Depth: spec plus conformance tests (why: Saku and Tora each carry a copy of one script that has
drifted 38 lines apart, and a wrong update step puts a broken version on the box; the template
`templates/ops/update-server.sh` and its test `templates/ops/update-server.test.mjs` already exist, so
one template every app copies is the point; a shared kit waits on G59 Q15)

## Applies to
Every app that runs on the box. An app with no CI yet (Kanri, today) answers "adopted" only with a
filed step that adds CI and the update script; the CI rules below then apply from that step.

## Source
W116 (the owner's request 2026-12-10: specs for what every app shares, so every app feels the same);
rules the apps already agree on, proposed 2026-12-14, not yet owner-reviewed. The direction itself is
the owner's, W100 (2026-12-07): "Updates reach the box only after a passing CI run" (`docs/directions.md`).
Built first in Saku (`ops/update-server.sh`), then Tora. Deepens `docs/home-server.md` section 7 and
`docs/ci.md` (Rules); those two stay the full text, this file only fixes the shared shape.

## Rules
1. Each app has exactly one update script, `ops/update-server.sh`, copied from
   `templates/ops/update-server.sh`. It differs from the template only in the app name, the
   variable prefix `<APP>_`, the state folder and the extra steps the app adds.
2. The box runs it as `ops/update-server.sh --auto` from `<app>-update.timer` every 5 minutes. By hand
   it prints the CI status as a warning and updates anyway.
3. In `--auto` mode it updates only to a commit whose check run named exactly `check` concluded
   `success` on GitHub, read by `ops/ci-status.sh <sha>`, and whose process check passed where the
   app has one (`docs/ci.md`, "Process check"), and to exactly that commit
   (`git merge --ff-only <sha>`), never a later one that arrived meanwhile.
4. The CI job id in `ci.yml` is `check`. Renaming it holds every update back.
5. The update takes the jobs lock, `~/.local/state/<app>/locks/jobs.lock` (a file holding the
   holder's process ID), before it changes anything. While it holds the lock no job starts; while a
   job holds the lock the update waits and tries again at the next tick. A lock whose holder process
   no longer runs is removed and taken.
6. When any step fails, it goes back to the commit before and to the Node version before (the link
   `~/.local/share/<app>/node`), keeps that version running, tells the admins, writes
   `~/.local/state/<app>/update-failed`, and does not try that commit again until a newer push.
   Migrations are add-only, so going back needs no down-migration.
7. A commit CI (or the process check) failed on is handled like a failed update at once, with step
   `ci` (or `process`) and its own admin text.
8. When a commit has waited 24 hours for a passing CI run, counted from the first check that found a
   commit waiting while the box stayed on its commit (a newer push does not restart the clock; an
   update does), the admins are told once. If the wait then moves to a process check with no run or
   no answer, they are told once more, naming the process check, on the same clock. A reported
   failure starts a new wait with its own clock.
9. A repo with uncommitted changes is not updated.
10. The restart uses one sudoers rule that allows only `systemctl restart <app>-app`.
11. `<APP>_UPDATE_REQUIRE_CI=0` turns the CI gate off. It is for a fork without CI; a box that runs the
    owner's own app never sets it.
12. The script logs to `update.log` in the app's log folder (place and format: EA23 rules 1-2) and the result goes to the
    app's activity log.
13. Every app's git repo has a remote named `box`; `origin` of a public repo is its `github.com` https
    address, not an ssh alias.
14. CI runs on every push to `main`; its tests are deterministic (no live network, no clock races); a
    red run is fixed by a new commit before other work, never re-run in the hope it turns green, and
    never skipped.
15. The private submodule is not gated by CI; the main repo's commit is.
16. A Go app replaces the Node steps (install Node, install packages) with its build step and keeps
    every other rule, including the lock and the rollback to the earlier binary.

## User-facing texts
The update texts are admin alerts in each app's language files. Keys follow `alerts.update.<step>`;
the current English texts are in Saku's and Tora's files (not copied here, `docs/home-server.md`
section 7 names the cases).

| Key | English |
|---|---|
| `alerts.update.failed` | Update to {commit} failed at step {step}. The box went back to the earlier version. |
| `alerts.update.ciFailed` | CI failed on {commit}. The box stays on the earlier version. |
| `alerts.update.waiting` | The box has waited 24 hours for a passing CI run on {commit}. |

## What each app may choose
- The extra steps (build, restart, plug-in load check, tests after install) and their order, after
  the lock and before the answer check.
- Whether a job-specific condition also holds the update back (Saku waits while a red re-check is open).
- The state folder and variable prefix names, inside the pattern above.

## Not covered
- Hardening of the update unit and the sudoers rule: waits on G59 Q26.
- A shared kit repo for the script: waits on G59 Q15 (until then the template is copied).
- Heartbeat that the update itself ran: waits on G59 Q25 (EA7).
- Kanri's update path inside the Claude VM and its CI: planned in Kanri's stage A (S10 point 3), not a
  G59 question; this spec applies once they exist.
- The process check gate: `docs/ci.md`, "Process check".

## Conformance checks
- C1. Given a new commit whose `check` run is `pending`, when the timer ticks, then nothing changes and
  the log notes the status once.
- C2. Given a commit with `check` `success`, when the timer ticks and no job runs, then the box is on
  exactly that commit, even if a later commit was pushed meanwhile.
- C3. Given a job holds `jobs.lock`, when the timer ticks on a green commit, then nothing changes and
  the next tick tries again.
- C4. Given a step fails after the new code is in place, when the script ends, then the old commit and
  the old Node are in use, `update-failed` exists, the admins got `alerts.update.failed`, and the next
  tick does not try that commit.
- C5. Given `check` concluded `failure`, then the admins get `alerts.update.ciFailed` and the box never
  left its version.
- C6. Given 24 hours with no update and CI not green, then one `alerts.update.waiting` goes out, not two.
- C7. Given the app's `ops/update-server.sh`, when compared with the template, then it differs only
  where rule 1 allows (a test lists the allowed lines).
- C8. Given `<APP>_UPDATE_REQUIRE_CI` unset, then the gate is on.

## Reference implementation
Saku `ops/update-server.sh` (349 lines; lock at its top, rollback, 24 h alert) with its test, and the
template `templates/ops/update-server.sh` with `templates/ops/update-server.test.mjs` and
`templates/ops/ci-status.sh`. Tora's copy (311 lines) follows the same shape.

## Known departures
- Saku: web build and restart not yet in the script (inventory 66); `private/` set to its recorded
  commit but not gated (same as the rule); its `ci-status.sh` differs from Tora's by one comment
  line; copy drifted from Tora's 38 lines; gap to file in Saku's actions file (re-copy from the
  template and run C7).
- Tora: own copy of 311 lines, drifted; also holds `env-value.sh` and `funnel-check.sh`; the CI gate
  names the `check` job and ignores `process-check` (as the template does); gap to file in Tora's
  actions file (re-copy from the template, keep the extra steps as marked additions).
- Kanri: no `.github/workflows/`, no `ops/ci-status.sh`, no update script;
  gap to file in Kanri's actions file (CI, then the script).
