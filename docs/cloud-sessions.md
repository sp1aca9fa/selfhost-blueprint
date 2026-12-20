# Claude cloud sessions (PC and home server off)

A cloud session is Claude Code on Anthropic's machines: started at claude.ai/code or from the phone, working on a fresh
copy of a GitHub repo, thrown away later. It is the way to go on coding when nothing at home answers. While the box is up,
its VM ([claude-vm.md](claude-vm.md)) is the better place: it has the private notes and pushes nothing by itself.

Only the three public repos (`selfhost-blueprint`, `saku`, `tora-v2`) are for it. Everything it pushes is public at once.

## What keeps `main` safe

A cloud session pushes with the right of the owner's GitHub account, so no text in a prompt is a wall. The wall is a rule on
GitHub, `cloud-only-claude-branches`
([cloud-rule.json](../templates/ops/claude-vm/cloud-rule.json)), in each of the three repos: every branch whose name does not
start with `claude/` can be made, changed or deleted only with a deploy key of that repo, never with the account. What follows:

| Who | Pushes with | `main` | `claude/<task>` |
|---|---|---|---|
| A cloud session | the account, lent by the GitHub connection | refused | yes |
| The owner, `git push` on the PC | the repo's key `~/.ssh/push-<repo>` (with a passphrase) | yes | yes |
| The owner, `box-push` on the box | the repo's key `~/.ssh/github-push-<repo>` | yes | yes |
| The owner, on GitHub's pages (merge, edit a file) | the account | refused: use a push | yes |

- The keys come from `templates/ops/claude-vm/push-keys.sh` (`pc` on the PC, `box <owner/repo> ...` on the box). It shows each
  key to add on GitHub with "Allow write access", proves it, and only then uses it. Fetching stays as it was.
- `cloud-rules-check` on the box reads the rule in every repo once a day, without a login, and alerts when it is missing, off,
  loosened or changed. Who may bypass it is shown to the owner only: that is checked by trying
  (`templates/ops/cloud/cloud-rehearse.sh`).
- Tags are outside the rule. The PC fetches none (`remote.origin.tagOpt --no-tags`) and names branches in full, so a tag called
  `main` fools nobody.

## Set up, once, in this order

The rule comes first in all three repos; only then is GitHub connected.

1. Trial on a throwaway public repo `rule-test`: import the rule, `push-keys.sh pc <folder>`,
   `cloud-rehearse.sh pc <folder>`: `rehearse: OK: 3 worked, 3 refused by GitHub`.
2. The keys for the real repos, on the PC and the box: `push-keys: OK: 3 of 3 repos`, twice.
3. The rule in the three repos (Settings, Rules, Rulesets, "Import a ruleset"), then `cloud-rehearse.sh real` on the PC and
   `sudo cloud-rules-check` on the box: both say OK.
4. claude.ai/code: connect GitHub with "Only select repositories" and only `rule-test`. Put the text of
   [stub.sh](../templates/ops/cloud/stub.sh) in the "Setup script" of the environment "Default"; keep that one environment.
5. In a cloud session on `rule-test`: `cloud-rehearse.sh cloud <owner>/rule-test`:
   `rehearse: OK: 1 worked, 14 refused by GitHub`.
6. Only then change the GitHub app's list to the three repos. A private repo is never on it.

## Each session

The setup script puts the shared agents, `/build` and the cloud rules
([cloud-claude.md](../templates/ops/cloud/cloud-claude.md)) in place. The first reply opens with `cloud setup: OK` and the
blueprint's commit. Without that line, or with `FAILED`: let it do nothing; raise the number in the setup script's first line,
save, and start a new session (a broken machine is otherwise reused for days).

- It pushes only when you ask for the push by name ("and push your claude/ branch").
- A branch, its commits and their messages are public at once, for good. Put no private detail in a prompt that asks for code.
- It has no private notes, ledgers, server or usage reading: what needs them is named in its report as not done.
- The report ends with the repo, the branch and the full commit id. Keep it: the id is how the work is taken over.

## Take it over: `claude/<task>`

In a session on the PC or in the box's VM, ask "take `claude/<task>`" with the commit id from the report. That session runs:

```
git fetch --no-tags https://github.com/<owner>/<repo>.git refs/heads/claude/<task>:refs/remotes/origin/claude/<task>
git rev-parse refs/remotes/origin/claude/<task>
git diff refs/heads/main...refs/remotes/origin/claude/<task>
```

The second line must print the report's id; another id means that someone pushed after it: stop and look. The branch is read
as a stranger's patch, never checked out in the main checkout, and reaches `main` through `/build` at its tier, a commit of
that session and the owner's push. Never by a merge on GitHub.

## Never

- `/web-setup`: it gives the cloud the PC's own GitHub login.
- A password, key or token in the cloud environment's variables or setup script, or its network access set to "Full": leave the
  network as it is.
- Accept new permissions the GitHub app asks for while away: nothing stops working without them.
- Switch off or delete the rule while GitHub is connected. A missing rule, also one you removed yourself: disconnect GitHub first.

## The way back, in this order

1. claude.ai/customize/connectors, GitHub, Disconnect. github.com/settings/installations, Claude, Uninstall.
2. The box, or the check rightly alerts at 3: `ssh -t box 'sudo cloud-rules-check --off'`. Do 3 in the same sitting: the next
   good reading starts the check again.
3. In each repo, Settings, Rules, Rulesets: delete `cloud-only-claude-branches`.
4. The PC, then the box:

```
for r in selfhost-blueprint saku tora-v2; do git -C ~/code/sp1aca9fa/$r config --unset remote.origin.pushurl; git -C ~/code/sp1aca9fa/$r config --unset remote.origin.tagOpt; done
sed -i '/^# cloud push keys: begin$/,/^# cloud push keys: end$/d' ~/.ssh/config
ssh box 'for r in selfhost-blueprint saku tora-v2; do mv ~/.ssh/github-push-$r ~/.ssh/off-github-push-$r; done'
```

5. Each repo's Settings, Deploy keys: delete `push-<repo>` and `github-push-<repo>`, never the passkey pusher's key.

## Limits

- The connection's rights cover more than pushes: the app may add webhooks and create repos. On a public repo a webhook sends
  only public things. Test both before any private repo or copy of one is ever given to it.
- A pushed workflow file runs on GitHub with the repo's own token. The rule holds for it too, but it could post a false failed
  check on `main`: the servers then wait and alert, and nothing wrong runs.
- Branches under `claude/` stay on GitHub until deleted by hand.
- Anyone who can act as the owner's account can switch the rule off. The daily check sees it the next day, not at once.
