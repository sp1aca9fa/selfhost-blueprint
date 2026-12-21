# box-sudo.sh: for the owner's step scripts (vm-update, vm-logs, box-run), which source it: the ssh passphrase and the
# box's sudo password asked at the start, the second checked at once, then given to every sudo of that run (the owner,
# 2026-12-21). Not a command.
# The password lives only in this shell's variable BOX_PW until the script ends or calls box_forget: never exported, never
# an argument (printf is the shell's own), never in a file. ssh carries it encrypted to sudo -S. No log runs while the
# passwords are typed, and the log after that takes the script's output, never the terminal: run-log is not used here, for
# it keeps what a terminal shows and Claude's sessions could change it. Only a base copy runs this: sessions cannot write there.
set +xa
unset BOX_PW; BOX_PW=""
box_forget() { BOX_PW=""; }
# No shared ssh connection: one left open in the background would hold the log open after the end.
ssh() { command ssh -o ControlPath=none "$@"; }
scp() { command scp -o ControlPath=none "$@"; }
# box_drain: throws away what was typed and not read (a password typed twice), else the owner's shell would run it as a
# command and keep it in its history, which Claude's sessions can read.
box_drain() { while IFS= read -rs -t 0.05 -n 4096 _ </dev/tty; do :; done 2>/dev/null; }

# box_script <name> <script> [args, already quoted for the box's shell]: the script as root on the box, its input empty.
# sudo -k asks whatever it remembers, so it always takes the password line itself.
box_script() {
  local n="$1" q="exec </dev/null"$'\n'"$2"; shift 2
  q="${q//\'/\'\\\'\'}"
  printf '%s\n' "$BOX_PW" | ssh -o ServerAliveInterval=30 box "sudo -k -S -p '' -- bash -c '$q' $n $*"
}

# box_ask: asks until the box takes it, 3 times at most. 0: BOX_PW is right.
box_ask() {
  local i s
  for i in 1 2 3; do
    { IFS= read -rs -p "the box's sudo password: " BOX_PW </dev/tty; } 2>/dev/tty || { echo; echo "no password read"; box_forget; return 1; }
    echo
    [ -n "$BOX_PW" ] || { echo "nothing typed"; continue; }
    echo "checking it on the box..."
    box_script check true >/dev/null 2>&1; s=$?
    [ "$s" != 0 ] || { echo "ok: nothing more is asked"; return 0; }
    [ "$s" != 255 ] || { echo "the box does not answer over ssh"; box_forget; return 1; }
    echo "the box did not take it"
  done
  box_forget; return 1
}

# box_end: the log's last lines.
box_end() {
  local s=$?
  trap - EXIT INT; box_forget
  exec >&5 2>&5; wait "$BOX_TEE" 2>/dev/null
  printf '\nexit: %s\nended: %s\n' "$s" "$(date '+%Y-%m-%d %H:%M:%S %z')" >&3
  box_drain
  echo "saved ${BOX_LOG/#"$HOME"/\~} (exit $s)"
  exit "$s"
}

# box_start <name> <script> [its args]: both passwords, then the log run-logs/<name>-<time>.log for all that follows.
# The log's folder is the main copy's, where Claude reads it. As in run-log (W158): a real folder only, held open, and a
# new file only, so a link planted there never aims this write elsewhere.
box_start() {
  local name="$1" self="$2" main dir b o; shift 2
  main="$(git -C "$(dirname "$self")" config claudebase.main)" && [ -d "$main/.git" ] ||
    { echo "$name: run the base copy's script (the link in ~/.local/bin), not $self" >&2; exit 2; }
  [ "${BOX_UNLOCKED:-}" = 1 ] || BOX_UNLOCKED=1 exec "$(dirname "$self")/ssh-unlock.sh" "$self" "$@"
  unset BOX_UNLOCKED
  trap box_drain EXIT; trap '' TSTP  # Ctrl+Z at the password prompt would show it
  box_ask || { echo "$name: STOPPED: no sudo password that the box takes; nothing done"; exit 1; }
  dir="$main/run-logs"
  [ -d "$dir" ] && [ ! -L "$dir" ] && exec 4<"$dir" && [ "$(readlink "/proc/$$/fd/4")" = "$(cd "$main" && pwd -P)/run-logs" ] ||
    { echo "$name: $dir is missing, a link or not a folder: nothing done (make it a plain folder: mkdir $dir)"; exit 2; }
  b="$name-$(date +%Y-%m-%d-%H%M%S).log"; BOX_LOG="$dir/$b"; o="/proc/$$/fd/4/$b"
  set -C
  { [ ! -e "$o" ] && [ ! -L "$o" ] && exec 3>"$o" && [ ! -L "$o" ]; } || { echo "$name: $BOX_LOG already exists or is a link: nothing done"; exit 2; }
  set +C; exec 3>>"/proc/$$/fd/3" 4<&-
  printf 'run-log: %s\nstarted: %s\ncommand: %s %s\n\n' "$name" "$(date '+%Y-%m-%d %H:%M:%S %z')" "$name" "$*" >&3
  exec 5>&1 </dev/null
  exec > >(trap '' INT; exec tee -p -a /dev/fd/3) 2>&1; BOX_TEE=$!
  trap box_end EXIT
  trap 'echo; echo "stopped with Ctrl+C; a step already running on the box goes on to its end there"; exit 130' INT
}
