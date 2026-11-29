#!/usr/bin/env bash
# Turns the server off safely. Kept for old habits: the box-wide stop is now box-stop
# (docs/home-server.md section 8), which stops every app joined to selfhost-apps.target.
#   sudo ops/safe-shutdown.sh [--wait <minutes>] [--no-poweroff] [--dry-run]
# --also <prefix> is accepted and no longer needed.
set -euo pipefail
usage() { echo "usage: sudo ops/safe-shutdown.sh [--wait <minutes>] [--no-poweroff] [--dry-run]" >&2; exit 2; }
ARGS=(--poweroff)
while [ $# -gt 0 ]; do
  case "$1" in
    --also) [ -n "${2:-}" ] || usage; echo "Note: --also $2 is no longer needed: box-stop stops every app in selfhost-apps.target."; shift 2 ;;
    --wait) [ -n "${2:-}" ] || usage; ARGS+=(--wait "$2"); shift 2 ;;
    --no-poweroff) ARGS[0]=--stop-only; shift ;;
    --dry-run) ARGS+=(--dry-run); shift ;;
    *) usage ;;
  esac
done
command -v box-stop >/dev/null || { echo "box-stop is not installed: see docs/home-server.md section 8 (templates/ops/box/install.sh)."; exit 1; }
exec box-stop "${ARGS[@]}"
