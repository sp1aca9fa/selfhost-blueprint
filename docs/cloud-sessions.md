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
- `cloud-rules-check` on the box reads the rule in every repo once a day, without a login, and alerts on a healthchecks check
  of its own when it is missing, off, loosened or changed. Who may bypass it is shown to the owner only: on the rule's page,
  and by trying (`templates/ops/cloud/cloud-rehearse.sh`). So a changed rule alerts every day until the owner has looked at
  that page, `cloud-rehearse.sh real` said OK and `sudo cloud-rules-check --known` was run; it is never taken as good by itself.
- Tags are outside the rule. The PC fetches none (`remote.origin.tagOpt --no-tags`) and names branches in full, so a tag called
  `main` fools nobody.

## Set up, once, in this order

The rule comes first in all three repos; only then is GitHub connected.

1. Trial on a throwaway public repo `rule-test`: import the rule, `push-keys.sh pc <folder>`,
   `cloud-rehearse.sh pc <folder>`: `rehearse: OK: 3 worked, 3 refused by GitHub`.
2. The keys for the real repos, on the PC and the box: `push-keys: OK: 3 of 3 repos`, twice.
3. The rule in the three repos (Settings, Rules, Rulesets, "Import a ruleset"); each rule's page shows "Deploy keys" as the only
   entry of its bypass list, set to "Always". Then `cloud-rehearse.sh real` on the PC says OK. Only then a healthchecks check for
   the rule (period 1 day, grace 30 hours: one day without GitHub's answer stays quiet), its address as a line `RULES_HC_URL=` in
   `/etc/selfhost-box/claude-vm.conf` on the box (the alerts start there), and at once `sudo cloud-rules-check --known`:
   `OK, watching`.
4. claude.ai/code: connect GitHub with "Only select repositories" and only `rule-test`. Put the text of
   [stub.sh](../templates/ops/cloud/stub.sh) in the "Setup script" of the environment "Default"; keep that one environment.
   Every other connector (mail, files, calendar, docs) is off for these sessions: see "Never".
5. In a cloud session on `rule-test`: `cloud-rehearse.sh cloud <owner>/rule-test`:
   `rehearse: OK: 1 worked, 14 refused by GitHub`.
6. Only then change the GitHub app's list to the three repos. A private repo is never on it.

## Each session

The setup script puts the shared agents, `/build` and the cloud rules
([cloud-claude.md](../templates/ops/cloud/cloud-claude.md)) in place. The first reply opens with `cloud setup: OK` and the
blueprint's commit. Without that line, or with `FAILED`: let it do nothing; raise the number in the setup script's first line,
save, and start a new session (a broken machine is otherwise reused for days).

- Before you start one: only GitHub is on in the session's list of connectors.
- It pushes only when you ask for the push by name ("and push your claude/ branch").
- A branch, its commits and their messages are public at once, for good. Put no private detail in a prompt that asks for code.
- It has no private notes, ledgers, server or usage reading (as long as GitHub is its only connector): what needs them is named
  in its report as not done.
- The report ends with the repo, the branch and the full commit id. Keep it: the id is how the work is taken over.

## Take it over: `claude/<task>`

Ask "take `claude/<task>`" with the commit id from the report, in a session on the PC, or in the box's VM after
`claude-vm sync <repo>` in the box's terminal (a VM session has no route to github.com; that command brings every branch of
the repo into the VM). The session runs, in the VM without the first line:

```
git fetch --no-tags https://github.com/<owner>/<repo>.git 'refs/heads/claude/<task>:refs/remotes/origin/claude/<task>'
git rev-parse 'refs/remotes/origin/claude/<task>'
git diff 'refs/heads/main...refs/remotes/origin/claude/<task>'
```

A name that does not match `^claude/[A-Za-z0-9._/-]+$` is refused before any of these lines is run: the name comes from outside,
and a shell would run what is in it.

The second line must print the report's id; another id means that someone pushed after it: stop and look. The branch is read
as a stranger's patch, never checked out in the main checkout, and reaches `main` through `/build` at its tier, a commit of
that session and the owner's push. Never by a merge on GitHub.

The report's ideas come first: the session files each as a step in the owner's list before it reads the code, since they are in
no file of the branch. A session that pushed nothing but had an idea: paste its report in a session on the PC or in the VM.

## Never

- `/web-setup`: it gives the cloud the PC's own GitHub login.
- A connector other than GitHub on in a cloud session (mail, files, calendar, docs). Connectors work at every network level, so
  text in a repo or a page that misleads the session could make it push something private to a public branch.
- A password, key or token in the cloud environment's variables or setup script, or its network access set to "Full": leave the
  network as it is.
- Accept new permissions the GitHub app asks for while away: nothing stops working without them.
- Switch off or delete the rule while GitHub is connected. A missing rule, also one you removed yourself: disconnect GitHub first.

## The way back, in this order

1. claude.ai/customize/connectors, GitHub, Disconnect. github.com/settings/installations, Claude, Uninstall.
2. The box, or the check rightly alerts at 3: `ssh -t box 'sudo cloud-rules-check --off'`. Do 3 in the same sitting: a rule
   still on the next day alerts. Before GitHub is ever connected again: step 3 of "Set up", up to `OK, watching`.
3. In each repo, Settings, Rules, Rulesets: delete `cloud-only-claude-branches`.
4. The PC, then the box:

```
for r in selfhost-blueprint saku tora-v2; do git -C ~/code/sp1aca9fa/$r config --unset remote.origin.pushurl; done
sed -i '/^# cloud push keys: begin$/,/^# cloud push keys: end$/d' ~/.ssh/config
ssh box 'for r in selfhost-blueprint saku tora-v2; do mv ~/.ssh/github-push-$r ~/.ssh/off-github-push-$r; done'
```

   The PC goes on fetching no tags (`tagOpt`), on purpose: one a session pushed could be named like a branch.
5. Each repo's Settings, Deploy keys: delete `push-<repo>` and `github-push-<repo>`, never the passkey pusher's key.

## Limits

- The connection's rights cover more than pushes: the app may add webhooks and create repos. On a public repo a webhook sends
  only public things. Test both before any private repo or copy of one is ever given to it.
- A pushed workflow file runs on GitHub with the repo's own token. The rule holds for it too, but it could post a false
  `check` on `main`. A false failure: the servers wait and alert. A false pass works only on an app whose `ops/ci-status.sh`
  is older than 2026-12-20 (W180: the green check must come from main's own run, itself green): its server may install a
  commit the owner pushed before its real checks are done; its own checks still run after the install.
- Branches under `claude/` stay on GitHub until deleted by hand.
- Anyone who can act as the owner's account can switch the rule off. The daily check sees it the next day, not at once.
  They can also add a deploy key with write access, which passes the rule and which the daily check cannot see: after any change
  of the rule that was not yours, look at each repo's Deploy keys too.
