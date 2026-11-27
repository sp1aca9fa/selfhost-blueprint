---
name: test-design
description: Design independent behavioral, boundary, property-based, integration, and regression tests from requirements.
---

# Test Design

1. Read requirements and public contracts without using implementation behavior as the expected answer.
2. Identify invariants and state transitions.
3. Create a scenario matrix: normal, boundary, invalid, failure, permission, concurrency, retry/idempotency, and regression.
4. Choose the lowest test level that genuinely verifies the behavior; add integration/E2E where boundaries matter.
5. For numeric or complex transformations, consider property-based and differential tests.
6. For critical code, consider mutation testing to assess whether tests detect deliberate defects.
7. Define deterministic fixtures and control time/randomness/external dependencies.
8. Ensure tests would fail before the fix or when the key behavior is deliberately broken.
9. Do not alter expected results to make implementation pass.

Output a prioritized test plan with scenario, setup, action, expected result, level, risk, and automation approach.
