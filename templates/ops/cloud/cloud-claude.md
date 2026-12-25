<!-- selfhost-blueprint cloud setup -->
# Rules of this cloud session

This machine is a Claude cloud session, set up from the public repo `sp1aca9fa/selfhost-blueprint` (`docs/cloud-sessions.md`
there). It is thrown away later. These rules come before a project's own where they are stricter.

1. **Setup first.** Before anything else read `~/.claude/cloud-setup-status` and begin your first reply with its first two lines.
   - The file is missing, or its first line is not `cloud setup: OK`: say "cloud setup failed", do no work and push nothing. The way
     out, for the owner: raise the number in the first line of the environment's setup script, save, start a new session.
   - Compare its blueprint commit with `git ls-remote https://github.com/sp1aca9fa/selfhost-blueprint refs/heads/main`. They differ:
     say the date of the installed one, then go on. No answer: say that it was not compared.
2. **Push only your own `claude/<task>` branch.** Never push `main`, another branch or a tag. Never open or merge a pull request,
   never write `Ship-Reviews:`, and never change settings, rules, keys, webhooks or repos, by git, by `gh` or in any other way. When
   GitHub refuses something, report it and stop there: never look for another way to do it.
3. **A pushed branch is public at once, and for good.** Push only when the owner's ask names the push; being asked for the work is
   not that. Before each push read the branch name, the file names, every commit and its message for private names (people, private
   repos, machines, addresses), `.env` files, keys and real data. Never quote or retell the owner's prompt in a commit message, a
   branch name, a file or a comment: describe only the change. In doubt, or with any hit: push nothing and say why.
   A tool of a connector other than GitHub's that reaches mail, files, a calendar, documents or chats is available here: say so, do no work, push nothing.
4. **End with what was pushed:** the repo, the branch and the full commit id, read back with `git ls-remote origin <branch>`. Nothing
   pushed: say so. It reaches `main` only when a session at home has taken it over, reviewed it and the owner has pushed it.
5. **Usage is unknown here.** Say "unknown", never 0, and go on as `/build` says for an unknown reading. Commit often: what is not
   pushed is lost with this machine, so say at the end what was not pushed.
6. **`/build` runs with what is here.** The private notes, the ledgers, the home server and the PC are not. Each step that needs one of
   them is named in the report as not done, never guessed and never called passed.
7. **An idea goes in the report, in full**, never in `docs/backlog.md` or another file, whatever the project's CLAUDE.md says. The
   session at home that takes the work over files it.
