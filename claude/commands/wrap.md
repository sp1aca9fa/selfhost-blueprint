---
description: End a session safely - file everything, update the hand-off, commit, so the next session (or a compaction) loses nothing
argument-hint: [anything to note for next time]
---

The owner is ending this session and will start fresh. Make sure nothing needed lives only in this
conversation. Note from the owner, if any: $ARGUMENTS

Work through these in order, quietly; fix gaps instead of listing them.

1. Items. Go through the conversation since the last wrap or the session start. Every item the
   owner raised or Claude found must be filed where the global rules put it (steps, decisions,
   open issues, ideas, assumptions, the work log; shared-setup items only in
   `~/code/sp1aca9fa/selfhost-blueprint/private/global-actions.md`). File any that are not, in full.
   An actions file that is an index (`/build` section 6) gets each item as its own file, then its
   `build` and `check`. Then `node ~/code/sp1aca9fa/selfhost-blueprint/tools/stand-ins.mjs`: exit 1
   (sandbox stand-ins a session left behind) needs the owner's step in the global actions file that
   holds its last line (the same `--rm` command each time, which looks again when it runs): add it,
   or, when one is open, update its count and date; never a second one.
2. Lasting instructions. An instruction from the owner in chat that outlives the task goes into the
   project's rules or Claude's memory (check for an existing entry first; update, do not duplicate).
3. Agents. List every agent still running (id, task, spec path, files it may edit). Do not wait for
   them; the hand-off says what to check.
4. Commit. Commit finished work that the project's rules allow Claude to commit, with the normal
   message rules. Leave unfinished work uncommitted and named in the hand-off. Never push (a cloud
   task, Claude Code on the web: only its own `claude/*` branch, as `/build` section 5 step 8 says).
5. Hand-off. Rewrite the project's hand-off file (`.agent-runs/handoff.md` unless the project's rules
   name another; git-ignored) in place, short, as current state: the owner's request and chat
   instructions the work still depends on; the plan with each step's state (done with its commit
   from step 4, in progress, next); decisions taken and why; agents from step 3; uncommitted
   changes and what they are; what to check first on resume (while a task follows `/build`: "Read
   `~/.claude/commands/build.md` again", and each part of it the task is using, by name). Nothing in progress: write only
   "No work in progress (<date>)". If the hand-off path is not git-ignored, say so in the report
   instead of creating it in a tracked place.
6. Report, short: what was filed where (one line each), the hand-off state, and one push line per
   repo with unpushed commits (for the blueprint, both repos), paths absolute, each push made by the
   protected base copy's `git-guard.sh` (one guard for every owner git line: it checks the repo, then
   pushes it itself with the git folder it checked pinned and `--recurse-submodules=no`; the
   blueprint's `tools/git-guard.sh` says what it checks):
   `~/code/sp1aca9fa/selfhost-blueprint-base/tools/git-guard.sh <repo> --push || echo "NOT PUSHED from <repo>: tell Claude"`.
   A submodule with unpushed commits goes first on its parent's line. Its `.git` a folder (Saku's
   `private/`):
   `~/code/sp1aca9fa/selfhost-blueprint-base/tools/git-guard.sh <repo>/<sub> --push && ~/code/sp1aca9fa/selfhost-blueprint-base/tools/git-guard.sh <repo> --push || echo "NOT PUSHED from <repo>: tell Claude"`;
   a `.git` file (the guard takes the parent as its second folder and checks the parent and the
   module's git folder):
   `~/code/sp1aca9fa/selfhost-blueprint-base/tools/git-guard.sh <repo>/<sub> <repo> --push && ~/code/sp1aca9fa/selfhost-blueprint-base/tools/git-guard.sh <repo> --push || echo "NOT PUSHED from <repo>: tell Claude"`.
   Never a separate `git push` after a guard: git would find the repo again, and a session can plant
   a `commondir`, break a `.git` or flip `.git/HEAD` so it uses another repo (W69, W85; a protected
   `commondir` holds `.` and is on the sandbox denyWrite list: the blueprint's `docs/sandbox.md`). A
   guard not found (the base not yet advanced past it) or a repo it refuses prints NOT PUSHED:
   nothing is pushed unguarded. End
   with the line the global rules require about new actions.
