# Push card (template)

Written by a reviewer that saw the diff, the touched files and the files naming them, never the PR
text or the author's reasoning. A change that cannot be reduced to one plain question is not sent.

1. **What changes**: <plain words>
2. **Limit it touches**: <the rule or barrier>
3. **Worst case**: kind <n>, kept there by <the limit>. Kinds: 1 wasted work; 2 something breaks in
   the setup or a dev copy; 3 data leaves; 4 production or money.
4. **Question**: <one question the owner can answer from their own life, no IT terms>
5. **Recommendation**: <yes or no, in one line>
6. **Script flags**: <every `loosens` and `unknown` line of `settings-tighten` verbatim; `tightens`
   lines past 3 as the verdict and what they share>; process check: <passed, or what is missing>
7. **Yes / no**
8. **Undo**: <the revert; then what makes it live:
   `test "$(cat .git/commondir 2>/dev/null || echo .)" = . && git pull --ff-only`
   and `cd ~ && "<main checkout>-base/claude/install.sh" --advance <full 40-hex sha of the revert's merge commit>`
   (G33 itself: the undo in `claude/README.md`), the first install again, or "nothing on a machine">

Minimum kind: a domain, MCP server, `env`, credential path, hook or code run outside the sandbox is 3
(4 until A41 and W52 are done); deploy, server, backups and accounts are 4; an added deny stays 2
(the script flags one naming a review tool or the rules it reads `unknown`, G40 Q2).

Which kinds need no card is the owner's standing answer, recorded here when given: none yet.
