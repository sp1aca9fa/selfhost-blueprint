# Sourced by box-stop, reboot-window, boot-check, install.sh (docs/home-server.md sections 7-8).
# BOX_ROOT (tests only) prefixes every path but /proc/locks; refused without $BOX_ROOT/.box-test-root.
R="${BOX_ROOT:-}"
if [ -n "$R" ] && [ ! -e "$R/.box-test-root" ]; then
  echo "$NAME: FAIL: BOX_ROOT is set but $R/.box-test-root is missing (never set it on the server)"
  exit 1
fi
CONF="$R/etc/selfhost-box/box.conf" STATE="$R/var/lib/selfhost-box" RUN="$R/run/selfhost-box" GRUBDIR="$R/boot/grub"
TRIAL="$STATE/trial" BAD="$STATE/kernels-bad" OUTBOX="$STATE/alerts-pending" KEPT="$STATE/kept-reboot" KEPTMSG="$STATE/kept-reboot-alert"
LOCKS=("$R/var/lib/dpkg/lock-frontend" "$R/var/lib/dpkg/lock" "$R/var/lib/apt/lists/lock"
  "$R/var/cache/apt/archives/lock" "$RUN/backup-pull.lock")
DRY=0 WHY=""

need_root() { [ "$DRY" = 1 ] || [ "$(id -u)" = 0 ] || { echo "$NAME: FAIL: run as root (sudo)"; exit 1; }; }
load_conf() {
  [ -r "$CONF" ] || { echo "$NAME: FAIL: cannot read $CONF"; return 1; }
  . "$CONF"
  [ -n "${BOX_HC_UPDATES_URL:-}" ] || { echo "$NAME: FAIL: BOX_HC_UPDATES_URL is empty in $CONF"; return 1; }
}
act() { if [ "$DRY" = 1 ]; then echo "would run: $*"; else "$@"; fi; }
in_list() { local x="$1" y; shift; for y in "$@"; do [ "$x" = "$y" ] && return 0; done; return 1; }
boot_id() { cat "$R/proc/sys/kernel/random/boot_id"; }
is_bad() { grep -qxF "$1" "$BAD" 2>/dev/null; }
mark_bad() { if [ "$DRY" = 1 ]; then echo "would mark kernel $1 bad"; else mkdir -p "$STATE" && echo "$1" >>"$BAD"; fi; }
failed_units() { systemctl list-units --failed --plain --no-legend | awk '{ print $1 }' | sort; }

# Running is any state but inactive, failed or unknown (activating, deactivating, reloading...).
is_running() { case "$(systemctl is-active "$1" 2>/dev/null || true)" in inactive | failed | unknown) return 1 ;; esac; }

# The apps (docs section 8): what selfhost-apps.target wants. Fills MEMBERS, TIMERS, JOBS (what each
# member timer starts, and member oneshots: waited for, stopped only after a yes) and APPS; else sets WHY and fails.
members() {
  local v u j x
  MEMBERS=() TIMERS=() JOBS=() APPS=()
  v="$(systemctl show -p LoadState --value selfhost-apps.target)" || { WHY="cannot read selfhost-apps.target"; return 1; }
  [ "$v" = loaded ] || { WHY="selfhost-apps.target is ${v:-unknown} (run install.sh)"; return 1; }
  v="$(systemctl show -p Wants --value selfhost-apps.target)" || { WHY="cannot read selfhost-apps.target"; return 1; }
  [ -n "$v" ] || { WHY="no app joined selfhost-apps.target"; return 1; }
  for u in $v; do
    case "$u" in
      ssh* | systemd* | tailscaled* | dbus* | getty* | apt-* | unattended* | cron* | ufw* | snap*) WHY="$u belongs to the system, not an app"; return 1 ;;
      *.service | *.timer) ;;
      *) WHY="$u in selfhost-apps.target is not a service or timer"; return 1 ;;
    esac
    [ "$(systemctl show -p LoadState --value "$u")" = loaded ] || { WHY="$u is not loaded"; return 1; }
    MEMBERS+=("$u")
    [[ "$u" == *.timer ]] || continue
    TIMERS+=("$u")
    j="$(systemctl show -p Unit --value "$u")" && [ -n "$j" ] || { WHY="cannot read the unit $u starts"; return 1; }
    in_list "$j" "${JOBS[@]}" || JOBS+=("$j")
  done
  for u in "${MEMBERS[@]}"; do
    [[ "$u" == *.service ]] && ! in_list "$u" "${JOBS[@]}" || continue
    v="$(systemctl show -p Type --value "$u")" && [ -n "$v" ] && x="$(systemctl show -p RemainAfterExit --value "$u")" ||
      { WHY="cannot read the type of $u"; return 1; }
    if [ "$v" = oneshot ] && [ "$x" != yes ]; then JOBS+=("$u"); else APPS+=("$u"); fi
  done
}

# Busy, seen without taking anything (Q5): apt's services, a backup pull (an rsync --server process), a lock
# (POSIX or flock) on apt's, dpkg's or the pull's lock file, by device and inode in /proc/locks.
busy() {
  local f id
  for f in apt-daily.service apt-daily-upgrade.service; do is_running "$f" && { echo "$f is running"; return 0; }; done
  pgrep -f -- '^([^ ]*/)?rsync --server' >/dev/null && { echo "a backup pull (rsync --server) is running"; return 0; }
  for f in "${LOCKS[@]}"; do
    [ -e "$f" ] || continue
    id="$(printf '%02x:%02x:%s' $(stat -c '%Hd %Ld %i' "$f"))"
    grep -qE "^[0-9]+: .* $id " /proc/locks && { echo "$f is locked"; return 0; }
  done
  return 0
}

# Alerts (Q7): healthchecks only. One file each in OUTBOX, sent to <url>/fail with the text as body,
# removed only once healthchecks accepted it; every later run retries. Printed as a FAIL line.
# A queue that cannot be written (a full /var): sent once at once, never dropped unsaid (review round 3).
alert() {
  local q=""
  echo "$NAME: FAIL: $*"
  [ "$DRY" = 0 ] || return 0
  if mkdir -p "$OUTBOX" && q="$(mktemp "$OUTBOX/$(date +%s).XXXXXX")" && printf '%s: %s\n' "$NAME" "$*" >"$q"; then
    flush || echo "$NAME: alert queued (healthchecks did not answer)"
  else
    [ -z "$q" ] || rm -f "$q" 2>/dev/null || true # an empty or cut file would block the ping or send a cut text
    curl -fsS -m 10 --retry 2 -o /dev/null --data-raw "$NAME: $*" "$BOX_HC_UPDATES_URL/fail" ||
      echo "$NAME: alert not sent: healthchecks did not answer and $OUTBOX cannot be written"
  fi
}
alert_once() { # <key> <text>: at most once a day per key
  local key="$1" today="$(date +%F)"
  shift
  ! grep -qx "$today $key" "$STATE/alerted" 2>/dev/null || { echo "$NAME: FAIL: $* (alerted today)"; return 0; }
  [ "$DRY" = 1 ] || { mkdir -p "$STATE" && { grep "^$today " "$STATE/alerted" || true; echo "$today $key"; } >"$STATE/alerted.new" 2>/dev/null &&
    mv "$STATE/alerted.new" "$STATE/alerted"; }
  alert "$@"
}
flush() {
  local f
  for f in "$OUTBOX"/*; do
    [ ! -f "$f" ] || { curl -fsS -m 10 --retry 2 -o /dev/null --data-binary "@$f" "$BOX_HC_UPDATES_URL/fail" && rm -f "$f"; } || return 1
  done
}
hc_log() { # <text>: install and --check prove the URL works; /log changes no check state
  local c
  c="$(curl -sS -m 10 --retry 2 -o /dev/null -w '%{http_code}' --data-raw "$1" "$BOX_HC_UPDATES_URL/log")" || true
  [[ "$c" =~ ^2[0-9][0-9]$ ]] || { echo "$NAME: FAIL: healthchecks answered HTTP ${c:-none} at $BOX_HC_UPDATES_URL/log: check the URL in $CONF"; return 1; }
}
# The success ping waits while an alert is queued: it would mark the check up over an unsent alert.
ping_ok() {
  [ "$DRY" = 0 ] && [ -z "$(ls -A "$OUTBOX" 2>/dev/null)" ] || return 0
  curl -fsS -m 10 --retry 2 -o /dev/null --data-raw "$1" "$BOX_HC_UPDATES_URL" || echo "$NAME: could not ping healthchecks"
}

# Kernel rules (minipc plan, "Updates and security" items 2 and 4). RUNNING = uname -r; INSTALLED =
# /boot/vmlinuz-<v> of the running flavour; NEWEST = the highest by sort -V not in kernels-bad;
# COMMITTED = the one installed kernel whose GRUB entry id equals saved_entry, else empty (unknown).
kernels() {
  local f v n=0
  RUNNING="$(uname -r)" && [ -n "$RUNNING" ] || { WHY="cannot read the running kernel"; return 1; }
  INSTALLED=()
  for f in "$R"/boot/vmlinuz-*-"${RUNNING##*-}"; do [ -f "$f" ] && INSTALLED+=("${f##*/vmlinuz-}"); done
  [ ${#INSTALLED[@]} -gt 0 ] || { WHY="no /boot/vmlinuz-*-${RUNNING##*-} found"; return 1; }
  NEWEST="$(for v in "${INSTALLED[@]}"; do is_bad "$v" || echo "$v"; done | sort -V | tail -1)"
  [ -n "$NEWEST" ] || { WHY="every installed kernel is marked bad"; return 1; }
  SAVED="$(grub-editenv "$GRUBDIR/grubenv" list | sed -n 's/^saved_entry=//p')" || { WHY="cannot read grubenv"; return 1; }
  COMMITTED=""
  for v in "${INSTALLED[@]}"; do [ -n "$SAVED" ] && [ "$(entry_id "$v")" = "$SAVED" ] && COMMITTED="$v" n=$((n + 1)); done
  [ "$n" = 1 ] || COMMITTED=""
}
# Serve targets in the JSON $1; answers <target>: HTTP 200-499 on localhost means the app answers (HTTP set).
proxies() { sed -nE 's/.*"Proxy": *"([^"]+)".*/\1/p' <<<"$1"; }
answers() { HTTP="$(curl -ksS -o /dev/null -m 5 -w '%{http_code}' "${1/#https+insecure:/https:}")" || true; [[ "$HTTP" =~ ^[234][0-9][0-9]$ ]]; }
next_entry() { grub-editenv "$GRUBDIR/grubenv" list | sed -n 's/^next_entry=//p'; }

# GRUB entry id of kernel $1: "<submenu id>><entry id>", or the entry id alone outside a submenu;
# exactly one non-recovery menuentry, else unknown (fails).
entry_id() {
  local cfg="$GRUBDIR/grub.cfg" line sub
  line="$(grep -E '^[[:space:]]*menuentry ' "$cfg" | grep -F "'gnulinux-$1-advanced-")" || return 1
  [ "$(wc -l <<<"$line")" = 1 ] || return 1
  sub="$(sed -nE "/^submenu .*'gnulinux-advanced-/{s/^submenu .*'(gnulinux-advanced-[^']*)'.*/\1/p;q}" "$cfg")"
  if [[ "$line" =~ ^[[:space:]] ]] && [ -n "$sub" ]; then printf '%s>' "$sub"; fi
  sed -E "s/.*'(gnulinux-[^']*-advanced-[^']*)'.*/\1/" <<<"$line"
}

# A trial is armed only when GRUB falls back by itself (Q3; review findings 2 and 12): grub.cfg boots
# saved_entry and no entry saves itself as default, GRUB can write grubenv (ext2/4 or FAT, no LVM,
# RAID or crypto under it), the committed kernel is known and kernel $1 has one entry, with panic=10
# (grub_blocker: GRUB's part, G36: a block here never reboots); Tailscale runs (boot-check needs it)
# and a hardware watchdog is active (box_blocker). Each prints its first reason; trial_blocker both.
grub_blocker() {
  local cfg="$GRUBDIR/grub.cfg" fs abs line
  grep -qF 'set default="${saved_entry}"' "$cfg" || { echo "grub.cfg does not boot saved_entry (GRUB_DEFAULT is not saved)"; return 0; }
  ! grep -qE '^[[:space:]]*savedefault' "$cfg" || { echo "grub.cfg saves every booted entry (GRUB_SAVEDEFAULT=true)"; return 0; }
  fs="$(grub-probe --target=fs "$GRUBDIR")" && abs="$(grub-probe --target=abstraction "$GRUBDIR")" || { echo "grub-probe failed on $GRUBDIR"; return 0; }
  [[ "$fs" =~ ^(ext2|fat)$ ]] && [ -z "$abs" ] || { echo "GRUB cannot write grubenv on $fs${abs:+ over $abs}"; return 0; }
  [ -n "$COMMITTED" ] || { echo "GRUB's saved_entry is not exactly one installed kernel (on a good kernel: sudo boot-check --commit-running)"; return 0; }
  entry_id "$1" >/dev/null || { echo "no single GRUB entry for kernel $1"; return 0; }
  line="$(awk -v id="'gnulinux-$1-advanced-" '$1 == "menuentry" && index($0, id) { on = 1 } on && $1 == "linux" { print; exit }' "$cfg")"
  [[ "$line" =~ [[:space:]]panic=10([[:space:]]|$) ]] || echo "the GRUB entry for kernel $1 has no panic=10"
}
box_blocker() {
  local wd="$R/sys/class/watchdog/watchdog0" wid
  grep -qE '"BackendState": *"Running"' <<<"$(tailscale status --json)" || { echo "Tailscale is not running, so boot-check could not judge"; return 0; }
  wid="$(cat "$wd/identity" 2>/dev/null || true)"
  [ "$(cat "$wd/state" 2>/dev/null)" = active ] && [ -n "$wid" ] && [[ "$wid" != *[Ss]oftware* ]] ||
    echo "no active hardware watchdog (watchdog0: ${wid:-none})"
}
trial_blocker() { local w; w="$(grub_blocker "$1")"; [ -n "$w" ] || w="$(box_blocker)"; [ -z "$w" ] || echo "$w"; }

# G36 (Claude's call under G46, 2026-12-02): when a new kernel cannot be tried, a reboot into the kept
# kernel lets library fixes in. The kept kernel is the one running now, not marked bad and GRUB's saved
# default (COMMITTED); GRUB boots it next: grub.cfg boots saved_entry and no one-shot next_entry is set.
# At most one such reboot a day: $KEPT holds "<date> <boot id>" from the hook (this boot's id: that
# reboot never came). An unreadable mark counts as done on the day it was written (its file time; an
# unknown time counts as today), never later (triage-1 fix 3). Prints the first reason there is none.
kept_blocker() {
  local ne d="" b="" m
  ! is_bad "$RUNNING" || { echo "the running kernel $RUNNING is marked bad"; return 0; }
  [ -n "$COMMITTED" ] && [ "$COMMITTED" = "$RUNNING" ] || { echo "GRUB's default is not the running kernel $RUNNING"; return 0; }
  grep -qF 'set default="${saved_entry}"' "$GRUBDIR/grub.cfg" || { echo "grub.cfg does not boot saved_entry"; return 0; }
  ne="$(next_entry)" || { echo "cannot read grubenv"; return 0; }
  [ -z "$ne" ] || { echo "GRUB's one-shot next_entry is set ($ne)"; return 0; }
  [ -e "$KEPT" ] || return 0
  read -r d b <"$KEPT" 2>/dev/null || true
  if [[ "$d" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; then
    [ "$d" != "$(date +%F)" ] || [ "$b" = "$(boot_id)" ] || echo "the box already rebooted into the kept kernel today"
  else
    m="$(stat -c %Y "$KEPT" 2>/dev/null || true)"
    [[ "$m" =~ ^[0-9]+$ ]] && [ "$m" -lt "$(date -d "$(date +%F)" +%s)" ] || echo "$KEPT is unreadable and was written today"
  fi
}
