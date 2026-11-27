# Testing Rules

- Tests must assert observable behavior, not implementation trivia.
- Add regression coverage for every fixed defect.
- Cover happy paths, boundary values, invalid inputs, permission failures, dependency failures, and relevant concurrency.
- Avoid mocks at the system boundary when a realistic local integration test is practical.
- Keep test data deterministic; control time, randomness, locale, and external dependencies.
- A test that only repeats the implementation's assumption is insufficient.
- Do not weaken/delete tests or update snapshots/golden values merely to get green.
- Report test commands and outcomes exactly.
