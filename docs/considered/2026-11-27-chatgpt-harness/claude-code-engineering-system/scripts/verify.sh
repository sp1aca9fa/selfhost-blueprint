#!/usr/bin/env bash
set -Eeuo pipefail

# Conservative generic verifier. It runs only checks explicitly supplied by the caller.
# Example: VERIFY_COMMANDS=("pnpm lint" "pnpm typecheck" "pnpm test") ./scripts/verify.sh
# Do not pass deployment, destructive, or production commands.

if [[ -z "${VERIFY_COMMANDS[*]:-}" ]]; then
  echo "No VERIFY_COMMANDS supplied. Inspect the repository and pass its real local verification commands."
  exit 2
fi

for command in "${VERIFY_COMMANDS[@]}"; do
  echo
  echo ">>> $command"
  bash -lc "$command"
done

echo
echo "All supplied verification commands completed successfully."
