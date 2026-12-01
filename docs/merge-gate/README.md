# Merge gate for `main` (drafts, nothing applied)

None of these files is at a place GitHub reads (`.github/`, the root or `docs/` `CODEOWNERS`), so
nothing here is live until the owner applies it.

| Draft | Applied as | What it does |
|---|---|---|
| `CODEOWNERS.draft` | `.github/CODEOWNERS`, the first place GitHub reads | owner review for the agents, the rules, the templates, the gate and code that runs outside the sandbox |
| `ruleset-main.draft.json` | body of `POST /repos/<owner>/<repo>/rulesets` | no delete or force-push of `main`; changes only by PR, with code-owner review and both checks |
| `checks.draft.yml` | `.github/workflows/checks.yml` | `tests`, and `settings-tighten` on each changed settings file of the merge commit, judged by its first parent's copy of the script |
| `card.md` | stays here | what the owner decides a change from |

Before applying: the App holds only contents and pull requests write and metadata read, and merges
only PRs it opened; A41 is done (no session can read the owner's `gh` token, which could approve or
merge as the owner); `<owner-login>` becomes the owner's login; each action is pinned to its full sha.
`integration_id` 15368 (GitHub Actions) and `actor_id` 5 (the admin role) are from memory; T6 and T10
read the real values. Only the admin bypasses, and only by merging a PR. Q5, the owner's choice: may
the owner bypass-merge a PR that fails a check, and their own PR on an owned path (GitHub never counts
the author's approval)? A no blocks both. `require_last_push_approval` is off (it would fail T1).

Once the ruleset is on, `main` takes no direct push, the owner's included: work goes on branches and
PRs merge on GitHub. The push step becomes
`test "$(cat .git/commondir 2>/dev/null || echo .)" = . && git pull --ff-only`, then
`cd ~ && "<main checkout>-base/claude/install.sh" --advance <sha>` with the merge commit's full 40-hex sha copied from its GitHub page (the
URL holds it), never from a local ref or `FETCH_HEAD` (see `claude/README.md`).

The apply step first passes these on a throwaway repo. The App: T3 cannot push a workflow change, T5
cannot push or force-push `main`, T12 cannot merge a PR failing `settings-tighten` (actor 5 excludes
it). Review: T1 a PR touching no owned path merges with no approval, and squash and rebase merges are
refused (if the API rejects `allowed_merge_methods`, drop it; build.md's drill line then reads "the
commit, or the merge that landed it"); T2 one touching `claude/` waits
for the owner; T8 an approval is dismissed when the App pushes again; T9 an App PR adding or editing a
CODEOWNERS file at any of the three places waits; T13 the owner's own PR on `claude/` merges only by
bypass. Checks: T4 a settings loosening fails; T6 a status from anything but GitHub Actions does not
count, and `gh api repos/<o>/<r>/commits/<sha>/check-runs --jq '.check_runs[].app.id'` prints 15368;
T11 retargeting a PR to `main` reruns the check and fails it; T14 two PRs on one head, one onto
an App-made branch whose `tools/settings-tighten.mjs` always passes: no run of the second sets main's
check. T7 GitHub shows no CODEOWNERS errors.
T10 the owner's direct push is refused, a bypass merge of a failing PR works as Q5 chose, and
`GET repos/<o>/<r>/rulesets/<id>` shows the admin role as the bypass actor.
