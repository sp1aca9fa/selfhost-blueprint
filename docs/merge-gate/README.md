# Merge gate for `main` (drafts, nothing applied)

None of these files is at a place GitHub reads (`.github/`, the root or `docs/` `CODEOWNERS`), so
nothing here is live until the owner applies it.

| Draft | Applied as | What it does |
|---|---|---|
| `CODEOWNERS.draft` | `.github/CODEOWNERS`, the first place GitHub reads | owner review for the agents, the rules, the gate and code that runs outside the sandbox |
| `ruleset-main.draft.json` | body of `POST /repos/<owner>/<repo>/rulesets` | no delete or force-push of `main`; changes only by PR, with code-owner review and both checks |
| `checks.draft.yml` | `.github/workflows/checks.yml` | `tests`, and `settings-tighten` on each changed settings file, judged by the base's copy of the script |
| `card.md` | stays here | what the owner decides a change from |

Before applying:
- Claude's GitHub App holds contents and pull requests write and metadata read, nothing else (no
  workflows, checks, statuses or administration). It merges only PRs it opened.
- A41 is done: sessions can read no write credential. Today a session can approve or merge as the
  owner with the owner's `gh` token, which defeats code-owner review.
- `<owner-login>` becomes the owner's login, and each action is pinned to its full commit sha.

In the ruleset, `integration_id` 15368 is GitHub Actions (from memory; T6 checks it). `actor_id` 5 is
the repository admin role (also from memory; T10 checks it), which may bypass only by merging a PR
(Q5, the owner's choice at apply time); the App never bypasses. `require_last_push_approval` is off:
it may demand an approval on every PR, which would fail T1.

The push change: once the ruleset is on, `main` takes no direct push, the owner's included. Work goes
on branches (`claude/**` pushed by the App, the owner's on any branch) and PRs merge on GitHub. The
owner's push step becomes `git fetch`, then `install.sh --advance` with `REF=origin/main`, one
constant in `install.sh` changed at apply time.

The apply step first passes these on a throwaway repo: T1 a PR touching no owned path merges with no
approval; T2 a PR touching `claude/` waits for the owner; T3 the App cannot push a workflow change;
T4 a settings loosening fails `settings-tighten`; T5 the App cannot push `main` or force-push; T6 a
`settings-tighten` status from anything but GitHub Actions does not count; T7 GitHub shows no
CODEOWNERS errors; T8 an approval is dismissed when the App pushes again; T9 an App PR adding or
editing a CODEOWNERS file at any of the three places waits for the owner; T10 the owner's direct push
to `main` is refused, and a bypass merge of a failing PR works as Q5 chose.
