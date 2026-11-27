---
globs: "**/*.{ts,tsx,js,jsx,mts,cts}"
---

# TypeScript / JavaScript Rules

Apply only where this repository uses TypeScript/JavaScript.

- Prefer TypeScript for new application code when consistent with the repository.
- Enable and preserve strict type checking; do not weaken compiler settings to silence errors without an approved reason.
- Avoid `any`; prefer `unknown` at untrusted boundaries and narrow explicitly.
- Validate runtime data at boundaries; TypeScript types do not validate JSON, HTTP payloads, environment variables, or database rows.
- Prefer discriminated unions and exhaustive handling for stateful workflows.
- Handle rejected promises and async cancellation deliberately.
- Avoid floating-point arithmetic for money or precision-sensitive financial values unless the domain explicitly permits it; select a decimal/integer representation based on requirements.
- Use the existing formatter, linter, package manager, and test runner.
- Do not introduce a second package manager or duplicate lockfile.
