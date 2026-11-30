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
8. **Undo**: revert the PR on GitHub, one click.

Minimum kind: a network domain, an MCP server, `env`, a credential path, a hook or new code that
runs outside the sandbox is at least 3; deploy, server, backups and accounts are 4. Until A41 (no
write credential in sessions) and W52 (the sandbox in every session) are done, domains, MCP, hooks,
code that runs and credential paths are 4, since their limit rests on those two; an added deny stays 2.

Which kinds need no card is the owner's standing answer, recorded here when given: none yet.
