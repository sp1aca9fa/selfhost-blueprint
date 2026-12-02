#!/usr/bin/env bash
# Copies the daily database backups of a MyApp server (the machine running the app and the daily
# run) to this machine, so a dead server disk does not take them along, and refreshes this
# machine's analysis copy (the newest backup, unpacked) for read-only tools. Mirrors the server's
# backup folder: what the server prunes is pruned here too, unless the server suddenly holds fewer
# than 3 backups (a new or wiped disk): then nothing is deleted.
#
#   ops/copy-backups.sh <ssh host> [folder]            copy now
#
# On the owner's PC it runs through run-pushed (docs/sandbox.md, "Commands that must run outside the
# sandbox"): entry `copy-backups` in ops/run-pushed.conf, so only GitHub main's copy ever runs
# unsandboxed. The Windows task (10 minutes after logon, then every 6 hours, no window) is set by
# the blueprint's `tools/run-pushed-install.sh --task myapp`; this script registers nothing.
#
# Folder for the copies: the argument, else MYAPP_COPY_DIR, else ~/backups/myapp (never this
# machine's own data folder, so local development backups do not mix with the server's).
# Remote folder: MYAPP_REMOTE_BACKUP_DIR, else .local/share/myapp/backups (relative to the ssh home).
# Analysis copy: MYAPP_ANALYSIS_DB, else <data folder>/analysis/myapp.db (MYAPP_DATA_DIR replaces the
# myapp folder, as in the app). Log: <state folder>/copy-backups.log (MYAPP_STATE_DIR likewise).
#
# The ssh host must log in without a password (a key).
# The analysis folder must be one no Claude session can write (docs/new-project.md, Hosting): the
# link checks and the mktemp part file below are only a second layer.
set -euo pipefail

if [ -n "${CI:-}" ] || [ -n "${VERCEL:-}" ]; then
  echo "copy-backups.sh refuses to run when CI or VERCEL is set (jobs run only on the server or the owner's PC)" >&2
  exit 1
fi

DATA="${MYAPP_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/myapp}"
ANALYSIS="${MYAPP_ANALYSIS_DB:-$DATA/analysis/myapp.db}"
REMOTE_DIR="${MYAPP_REMOTE_BACKUP_DIR:-.local/share/myapp/backups}"
STATE_DIR="${MYAPP_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/myapp}"
LOG="$STATE_DIR/copy-backups.log"

if [ "${1:-}" = "install" ]; then
  echo "copy-backups.sh registers no Windows task any more: the owner runs the blueprint's tools/run-pushed-install.sh --task myapp (docs/sandbox.md)" >&2
  exit 2
fi
HOST="${1:?usage: copy-backups.sh <ssh host> [folder]}"
# A host is a plain ssh alias or name: never an option such as -oProxyCommand=..., which ssh and
# rsync would run.
if ! [[ $HOST =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
  echo "the ssh host must be a name of letters, digits and . _ -, starting with a letter or digit: $HOST" >&2
  exit 2
fi
case "$REMOTE_DIR" in
  '' | *[!A-Za-z0-9._/~-]*)
    echo "MYAPP_REMOTE_BACKUP_DIR may only contain letters, digits and . _ / ~ -" >&2
    exit 1
    ;;
esac
LOCAL_DIR="${2:-${MYAPP_COPY_DIR:-$HOME/backups/myapp}}"
# The log is opened by name: a link planted there would make this run write wherever it points.
if [ -L "$STATE_DIR" ]; then
  echo "the state folder is a link, refusing to write the log through it: $STATE_DIR" >&2
  exit 1
fi
mkdir -p "$LOCAL_DIR" "$STATE_DIR"
if [ -L "$LOG" ]; then
  echo "the log is a link, refusing to write through it: $LOG" >&2
  exit 1
fi
exec >>"$LOG" 2>&1
echo "=== $(date -Iseconds) from $HOST"

SSH_OPTS="-o BatchMode=yes -o ConnectTimeout=15"
# A failed count (ssh error, not a number) aborts: nothing is copied or deleted on a guess.
held="$(ssh $SSH_OPTS "$HOST" "find $REMOTE_DIR -maxdepth 1 -name 'myapp-*.db.gz' -size +0c 2>/dev/null | wc -l")" || {
  echo "could not count the server's backups (ssh failed): nothing copied or deleted"
  exit 1
}
held="${held//[[:space:]]/}"
case "$held" in
  '' | *[!0-9]*)
    echo "the server's backup count is not a number ('$held'): nothing copied or deleted"
    exit 1
    ;;
esac
delete=()
if [ "$held" -ge 3 ]; then
  delete=(--delete)
else
  echo "the server holds $held non-empty backup(s): copying without deleting anything here"
fi
rsync -a ${delete[@]+"${delete[@]}"} --include='myapp-*.db.gz' --exclude='*' -e "ssh $SSH_OPTS" \
  "$HOST:$REMOTE_DIR/" "$LOCAL_DIR/"
newest="$(ls "$LOCAL_DIR"/myapp-*.db.gz 2>/dev/null | sort | tail -1 || true)"
echo "$(ls "$LOCAL_DIR"/myapp-*.db.gz 2>/dev/null | wc -l) backup(s) here, newest $(basename "${newest:-none}")"

# The analysis copy follows the newest backup. The part file gets a fresh name (mktemp, never an
# existing file or link) and replaces the copy by a rename, which never follows a link.
part=
trap '[ -z "$part" ] || rm -f -- "$part"' EXIT
if [ -n "$newest" ] && [ "$newest" -nt "$ANALYSIS" ]; then
  ANALYSIS_DIR="$(dirname "$ANALYSIS")"
  if [ -L "$ANALYSIS_DIR" ]; then
    echo "the analysis folder is a link, refusing to write through it: $ANALYSIS_DIR"
    exit 1
  fi
  mkdir -p "$ANALYSIS_DIR"
  part="$(mktemp "$ANALYSIS.part.XXXXXX")"
  if ! gunzip -c "$newest" >"$part"; then
    rm -f "$part"
    echo "could not unpack $(basename "$newest"): analysis copy left as it was"
    exit 1
  fi
  if command -v sqlite3 >/dev/null 2>&1; then
    if [ "$(sqlite3 "$part" 'PRAGMA integrity_check' 2>&1)" != "ok" ]; then
      rm -f "$part"
      echo "integrity check failed for $(basename "$newest"): analysis copy left as it was"
      exit 1
    fi
  else
    echo "sqlite3 not found: integrity check skipped"
  fi
  # A leftover write-ahead log of the old copy must not be applied to the new file.
  rm -f "$ANALYSIS-wal" "$ANALYSIS-shm"
  mv -f -- "$part" "$ANALYSIS"
  part=
  # Carry the backup's (server) mtime: a rewritten backup refreshes, clock skew does not matter.
  touch -r "$newest" "$ANALYSIS"
  echo "analysis copy refreshed"
fi
