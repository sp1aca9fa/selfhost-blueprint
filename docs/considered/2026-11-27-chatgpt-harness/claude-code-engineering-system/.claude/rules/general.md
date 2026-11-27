# General Engineering Conduct

- Inspect neighboring code before choosing a pattern.
- Make small, cohesive changes; avoid unrelated cleanup.
- Prefer explicit names and straightforward control flow.
- Validate external input at boundaries and keep internal types meaningful.
- Do not use `any`, unchecked casts, blanket exception handling, or silent fallbacks to bypass design problems.
- Avoid adding dependencies for trivial functionality.
- Document non-obvious decisions, not obvious code.
- Preserve compatibility unless the task explicitly changes it.
- Never claim behavior was tested by inspection alone.
