#!/usr/bin/env bash
# Installs box-stop, the reboot window and boot-check (docs/home-server.md sections 7-8).
# Refuses while a trial kernel waits for its verdict or apt or a pull is busy. Never overwrites
# /etc/selfhost-box/box.conf; uninstall keeps it and /var/lib/selfhost-box.
set -euo pipefail
NAME=install
SRC="$(dirname "$(readlink -f "$0")")"
. "$SRC/box-common.sh"
UN=0
case "${1:-}" in "") ;; --dry-run) DRY=1 ;; --uninstall) UN=1 ;;
  *) echo "usage: sudo ./install.sh [--dry-run] | --uninstall" >&2; exit 2 ;; esac
need_root
LIB="$R/usr/local/lib/selfhost-box" SD="$R/etc/systemd/system"
UNITS=(selfhost-apps.target reboot-window.service reboot-window.timer boot-check.service boot-check.timer
  trial-deadline.service trial-deadline.timer selfhost-watchdog.service)
ENABLE=(reboot-window.timer boot-check.timer trial-deadline.timer selfhost-watchdog.service)
LINKS=("$R/usr/local/sbin/box-stop" "$R/usr/local/sbin/reboot-window" "$R/usr/local/sbin/boot-check")
FILES=("grub-selfhost-box.cfg:$R/etc/default/grub.d/99-selfhost-box.cfg"
  "watchdog.conf:$R/etc/systemd/system.conf.d/50-selfhost-watchdog.conf"
  "tmpfiles.conf:$R/etc/tmpfiles.d/selfhost-box.conf" "needrestart.conf:$R/etc/needrestart/conf.d/50-selfhost-box.conf"
  "trial-fallback.conf:$SD/emergency.service.d/50-selfhost-box.conf" "trial-fallback.conf:$SD/rescue.service.d/50-selfhost-box.conf")
[ ! -f "$TRIAL" ] || { echo "install: FAIL: a trial kernel waits for boot-check ($TRIAL): try after its verdict"; exit 1; }
why="$(busy)"
[ -z "$why" ] || { echo "install: FAIL: busy: $why"; exit 75; }

if [ "$UN" = 1 ]; then
  # Without the GRUB settings GRUB_DEFAULT is 0 and panic=10 is gone: a bad kernel still installed
  # could boot and hang (review finding 9).
  for v in $(cat "$BAD" 2>/dev/null); do
    [ -e "$R/boot/vmlinuz-$v" ] || continue
    # Every installed package of that version: on newer kernels the image is in linux-image-unsigned-$v,
    # not linux-image-$v (A49 rehearsal, kernel 7.0). dpkg's status lists Package before Status.
    pk="$(awk -v s="-$v" '/^Package: /{p=$2} /^Status: [a-z]+ ok installed$/{if (length(p) > length(s) && substr(p, length(p) - length(s) + 1) == s) print p}' "$R/var/lib/dpkg/status" 2>/dev/null | sort | paste -sd' ')"
    echo "install: FAIL: kernel $v is marked bad and still installed. First: sudo apt purge ${pk:-linux-image-$v}"; exit 1
  done
  act systemctl disable --now "${ENABLE[@]}" || echo "install: the units were not enabled"
  for u in "${UNITS[@]}"; do act rm -f "$SD/$u"; done
  for f in "${FILES[@]}"; do act rm -f "${f#*:}"; done
  act rm -f "${LINKS[@]}" "$LIB"/*.sh
  act rmdir --ignore-fail-on-non-empty "$LIB"
  act systemctl daemon-reload
  act update-grub
  echo "install: OK: uninstalled (kept $CONF and $STATE)"
  exit 0
fi

[ "$SRC" != "$LIB" ] || { echo "install: FAIL: run the install.sh of the blueprint copy, not $LIB"; exit 1; }
[ -e "$CONF" ] || act install -D -m 0600 "$SRC/box.conf.example" "$CONF"
[ -e "$CONF" ] || CONF="$SRC/box.conf.example" # a dry run on a fresh box reads the example
load_conf || { [ "$DRY" = 1 ] && NOURL=1; } || { echo "install: set it in $CONF (box.conf.example explains each line), then run install.sh again"; exit 1; }
[[ "${BOX_WATCHDOG_MODULE:-}" =~ ^[A-Za-z0-9_]+$ ]] || { echo "install: FAIL: BOX_WATCHDOG_MODULE in $CONF is not a module name"; exit 1; }
[ "$DRY" = 1 ] || hc_log "install" || exit 1 # a mistyped URL would silence every alert
for s in box-common box-stop reboot-window boot-check install; do act install -D -m 0755 "$SRC/$s.sh" "$LIB/$s.sh"; done
for u in "${UNITS[@]}"; do act install -D -m 0644 "$SRC/$u" "$SD/$u"; done
for f in "${FILES[@]}"; do act install -D -m 0644 "$SRC/${f%%:*}" "${f#*:}"; done
for l in "${LINKS[@]}"; do act mkdir -p "${l%/*}" && act ln -sfn "$LIB/${l##*/}.sh" "$l"; done
act systemctl daemon-reload
act systemd-tmpfiles --create "$R/etc/tmpfiles.d/selfhost-box.conf"
act update-grub
act systemctl enable "${ENABLE[@]}"
act systemctl start reboot-window.timer
# GRUB's saved_entry not exactly one installed kernel: the running one becomes the default (finding 2).
kernels || { echo "install: FAIL: $WHY"; exit 1; }
[ -n "$COMMITTED" ] || act "$SRC/boot-check.sh" --commit-running
act "$SRC/reboot-window.sh" --snapshot || echo "install: once the apps joined selfhost-apps.target: sudo reboot-window --snapshot"
[ -z "${NOURL:-}" ] || { echo "install: FAIL: a real run stops before installing anything until BOX_HC_UPDATES_URL is set (above)"; exit 1; }
echo "install: OK. Reboot once (the watchdog and GRUB settings start then), then: sudo reboot-window --check"
