#!/bin/bash
# run-log <name> <command...>: runs a command in this terminal as usual (prompts, passwords, ssh -t all work) and
# keeps a copy of its output in the blueprint's run-logs/<name>-<YYYY-MM-DD-HHMMSS>.log (git-ignored), where
# Claude reads it: the owner says "verify failed, check the logs" instead of pasting. Installed once on the PC as
# ~/.local/bin/run-log (a link here). Only what the terminal shows is kept: typed input it does not echo (an ssh
# passphrase, a sudo password) never reaches the log. Colour and cursor codes and carriage returns are taken out.
# The exit code is the command's; Ctrl-C ends the command, and the log is still written.
set -u
[ $# -ge 2 ] || { echo "usage: run-log <name> <command...>   (e.g. run-log verify ssh -t box 'sudo claude-vm verify')" >&2; exit 2; }
name="$1"; shift
[[ "$name" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$ ]] || { echo "run-log: the name '$name' may hold only letters, digits, . _ -" >&2; exit 2; }
dir="$(cd "$(dirname "$(readlink -f "$0")")/../.." && pwd -P)/run-logs"
# W158: sessions can write run-logs/, and a link planted there (the folder, a log's name) would aim the owner's writes
# elsewhere: so a real folder only, held open as fd 4 (a swap after the check cannot move the log: it is opened
# through fd 4), the log opened once and only new (noclobber: any existing name refused), then fd 3.
[ -d "$dir" ] && [ ! -L "$dir" ] && exec 4<"$dir" && [ -d "/proc/$$/fd/4" ] && [ "$(readlink "/proc/$$/fd/4")" = "$dir" ] ||
  { echo "run-log: $dir is missing, a link or not a folder: nothing run (make it a plain folder: mkdir $dir)" >&2; exit 2; }
command -v script >/dev/null || { echo "run-log: no 'script' command (util-linux): sudo apt install bsdutils" >&2; exit 2; }
b="$name-$(date +%Y-%m-%d-%H%M%S).log"; f="$dir/$b"; o="/proc/$$/fd/4/$b"
set -C
{ [ ! -e "$o" ] && [ ! -L "$o" ] && exec 3>"$o" && [ ! -L "$o" ]; } || { echo "run-log: $f already exists or is a link: nothing run" >&2; exit 2; }
exec 4<&-
cmd="$(printf '%q ' "$@")"
raw="$(mktemp)" || exit 1
trap 'rm -f -- "$raw"' EXIT
printf 'run-log: %s\nstarted: %s\ncommand: %s\n\n' "$name" "$(date '+%Y-%m-%d %H:%M:%S %z')" "${cmd% }" >&3
trap : INT  # caught, not ignored (an ignored INT would pass to the command): Ctrl-C ends the command, the log is still written
script -q -e -f -c "$cmd" "$raw" 3>&-
s=$?
trap - INT
sed -e 's/\x1b\[[0-9;?]*[A-Za-z]//g' -e 's/\x1b[()][A-Za-z0-9]//g' -e 's/\x1b[=>]//g' -e 's/\r*$//' -e 's/.*\r//' "$raw" |
  grep -av '^Script \(started\|done\) on ' >&3
printf '\nexit: %s\nended: %s\n' "$s" "$(date '+%Y-%m-%d %H:%M:%S %z')" >&3
echo "run-log: saved ${f/#"$HOME"/\~} (exit $s)" >&2
exit "$s"
