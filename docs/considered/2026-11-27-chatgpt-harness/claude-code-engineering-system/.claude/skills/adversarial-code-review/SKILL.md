---
name: adversarial-code-review
description: Review a diff skeptically for defects, regressions, edge cases, and requirement mismatches before merge.
---

# Adversarial Code Review

1. Read original task and authoritative requirements before reading the implementation explanation.
2. Inspect full diff and relevant surrounding code/callers.
3. Trace each changed path through input, authorization, state, persistence, output, and errors.
4. Challenge assumptions and test the most failure-prone paths.
5. Inspect whether tests could pass while behavior is still wrong.
6. Run safe targeted checks where useful.
7. Report only actionable findings with evidence.

Finding format:
- Severity: Critical / High / Medium / Low
- Confidence: confirmed / likely / speculative
- Location:
- Trigger scenario:
- Evidence:
- Impact:
- Recommended correction:
- Regression test:

Do not edit code. Do not report hypothetical concerns as confirmed vulnerabilities. If no findings, state review scope and limitations.
