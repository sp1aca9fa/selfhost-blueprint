---
description: Rewrite a prompt into a stronger one (what a top professional would also do, assumptions marked) and return it without running it
argument-hint: <the prompt to sharpen>
---

Prompt to sharpen: $ARGUMENTS

Do not run it: no agents, no file changes, no work toward the task. Return the rewritten prompt for
the owner to read, edit and run.

1. Read the prompt for what it wants and what it leaves out. Look at the project, its rules and the
   files it names only as far as the rewrite needs to be specific.
2. Rewrite it so a fresh session could do the job right: the goal, what the owner is after, what
   done looks like, the limits, the files and rules that matter, the agent or command that fits.
   Keep the owner's intent and voice. Do not widen the scope.
3. Add what a top professional in this kind of work would also do that was not asked: the checks,
   the edge cases, what to verify before calling it done. One short line each. Anything that costs a
   lot or changes the scope goes in as "optional", not as a requirement.
4. Mark every assumption inline as `(assumed: ...)` so the owner can strike it. A missing fact that
   would change the work is a question after the prompt, not a guess.

Output, nothing else:

```
<the rewritten prompt, one block>

Added: <what you added beyond the request, one line each>
Assumed: <each assumption, or none>
Questions: <only what would change the work, or none>
```
