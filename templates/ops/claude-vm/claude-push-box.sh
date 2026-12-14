# claude-push-box.sh: the passkey push gate's box side (W99 plan 1.2-1.4, 1.8, 1.9.6, 1.10), sourced by install.sh
# (pg_refuse before any change, pg_install, pg_pubkey, pg_remove) and by claude-vm-check.sh (pg_watch, each minute).
# Needs R, SRC, SD, DRY, W and the PUSHGATE_* conf (load_vm_conf); install's change, put and fail; the check's
# alert and alert_once. Serve is read only through `claude-push.py serve-judge` (the same judge enroll uses).
PGU=claude-push PGW=claude-push-web
PGH="$R/var/lib/claude-push" PGV="$R/var/lib/claude-push-view" PGI="$R/var/lib/claude-push-inbox"
PGE="$R/etc/selfhost-box/claude-push" PGC="$R/run/claude-push-check" PGLINK="$R/usr/local/sbin/claude-push"
PGLOCK="$R/run/claude-push-enroll.lock"
PGUNITS=(claude-push.service claude-push.timer claude-push.path claude-push-web.socket claude-push-web.service)
PGKEY='^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/]{48,80}=*$'

# pg_judge: "<page> <enroll> <rp|-> <host|-> <page port alone>" (claude-push.py serve_judge). Tailscale missing or not answering, or
# the low-port floor unreadable, is never read as fine: tailscale-unreadable or lowport-unreadable.
pg_judge() {
  local s p t u
  command -v tailscale >/dev/null || { echo "tailscale-unreadable taken - - taken"; return 0; }
  u="$(head -c 12 "$R/proc/sys/net/ipv4/ip_unprivileged_port_start" 2>/dev/null | tr -d '[:space:]')" || u=""
  [[ "$u" =~ ^(0|[1-9][0-9]{0,4})$ ]] || { echo "lowport-unreadable taken - - taken"; return 0; }
  s="$(timeout 30 tailscale serve status --json 2>/dev/null)" || s=x
  p="$(timeout 30 tailscale debug prefs 2>/dev/null)" || p=x
  t="$(timeout 30 tailscale status --json 2>/dev/null)" || t=x
  [ -n "$s" ] || s='{}'
  printf '{"serve":%s,"prefs":%s,"status":%s}' "$s" "${p:-x}" "${t:-x}" |
    python3 -I "$SRC/claude-push.py" serve-judge "$PUSHGATE_HTTPS_PORT" "$PUSHGATE_LOCAL_PORT" \
      "$PUSHGATE_ENROLL_HTTPS_PORT" "$PUSHGATE_ENROLL_LOCAL_PORT" "$u" ${PUSHGATE_OPERATOR_OK:+"$PUSHGATE_OPERATOR_OK"} 2>/dev/null ||
    echo "tailscale-unreadable taken - - taken"
}

# pg_map [change]: the page's Serve mapping, made by install (through change: shown in a dry run) and by the
# minute check when the mapping is gone (plan 1.9.6; triage fix 2). The one place that command is written.
pg_map() { "$@" timeout 30 tailscale serve --bg "--https=$PUSHGATE_HTTPS_PORT" "http://127.0.0.1:$PUSHGATE_LOCAL_PORT"; }

# pg_hold, pg_free (triage-2 fix 4): install.sh's copy loop replaces claude-push.py and claude-push-run.sh between
# pg_refuse and pg_install (pg_remove with PUSHGATE=off); a tick under way then would call the new runner from the
# old code (or the reverse), and a push it starts would be recorded unknown. So pg_refuse takes the pusher's own
# run lock, the one every tick holds for its whole run (a tick that finds it held does nothing and exits), waiting
# 2 min at most; pg_install and pg_remove let it go at their end. No lock file: no tick ever ran, nothing to wait
# for (root never makes it: the pusher, who makes it, must be able to open it). Opened read-only, never through a
# link or onto anything but a plain file (checked again on the open file). A dry run takes no lock.
pg_hold() {
  local f="$PGH/run.lock" a b
  [ "$DRY" = 0 ] && [ -z "${PGFD:-}" ] || return 0
  [ ! -L "$f" ] || fail "${f#"$R"} is a link: remove it and run this again"
  [ -e "$f" ] || return 0
  [ -f "$f" ] || fail "${f#"$R"} is not a plain file: remove it and run this again"
  exec {PGFD}<"$f"
  a="$(stat -L -c '%d:%i:%F' "/dev/fd/$PGFD")" b="$(stat -c '%d:%i:%F' "$f")"
  [ "$a" = "$b" ] && [[ "$a" == *:regular* ]] || fail "${f#"$R"} changed while being opened: run this again"
  flock -w 120 "$PGFD" || fail "a push is under way; run this again in a few minutes"
}
pg_free() { [ -z "${PGFD:-}" ] || { exec {PGFD}<&-; PGFD=""; }; }

# Install, before anything changes (plan 5.3's messages): with PUSHGATE=on Tailscale's state; then the pusher's run
# lock either way (pg_hold). Sets PGPAGE PGENR PGRP PGHOST.
pg_refuse() {
  [ "$PUSHGATE" = on ] || { pg_hold; return 0; }
  command -v tailscale >/dev/null || fail "PUSHGATE=on but tailscale is not installed: the approval page is reached only through Tailscale Serve"
  read -r PGPAGE PGENR PGRP PGHOST _ <<<"$(pg_judge)"
  case "$PGPAGE" in
    ok | unmapped) ;;
    operator-set) fail "operator set: refused (Tailscale has an operator user, who could change Serve without sudo; PUSHGATE_OPERATOR_OK in the conf tolerates exactly one: docs/claude-vm.md, Passkey push approval)" ;;
    low-ports-open) fail "low-ports-open: net.ipv4.ip_unprivileged_port_start is at or below port $PUSHGATE_LOCAL_PORT or $PUSHGATE_ENROLL_LOCAL_PORT, so any user could take the page's port: refused" ;;
    funnel-on | serve-taken) fail "serve port taken: refused (Tailscale Serve port $PUSHGATE_HTTPS_PORT is used by something else or open to the internet with Funnel: tailscale serve status; or choose another PUSHGATE_HTTPS_PORT)" ;;
    *) fail "Tailscale's state cannot be read ($PGPAGE): the push gate is not installed" ;;
  esac
  [ "$PGENR" = free ] || fail "serve port taken: refused (Tailscale Serve port $PUSHGATE_ENROLL_HTTPS_PORT, for enrolling a passkey, is in use: an enroll still running, or another app's)"
  pg_hold
}

# Install, PUSHGATE=on: the users and folders of plan 1.2-1.3, the root-owned settings, the pusher's VM key, the
# command, the units and the page's Serve mapping. The nft rule comes with the wall (claude-vm-common.sh).
pg_install() {
  local d o m u pu=0 tg
  getent passwd "$PGU" >/dev/null || change useradd --system --user-group --home-dir /var/lib/claude-push --no-create-home --shell /usr/sbin/nologin "$PGU"
  getent passwd "$PGW" >/dev/null || change useradd --system --user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin "$PGW"
  # root's parent (/var/lib): made 0700 root's, then handed over (chown -h: never through a link)
  for d in "$PGH:$PGU:$PGU:700" "$PGV:$PGU:$PGW:2750" "$PGI:$PGU:$PGW:3770"; do
    IFS=: read -r d o u m <<<"$d"
    [ ! -L "$d" ] || fail "$d is a link: remove it and run this again"
    [ "$(stat -c '%U %G %a' "$d" 2>/dev/null)" = "$o $u $m" ] && continue
    [ -d "$d" ] || change install -d -m 700 "$d"
    change chown -h "$o:$u" "$d"
    change chmod "$m" "$d"
  done
  [ -d "$PGC" ] || change install -d -m 755 "$PGC"
  read -ra tg <<<"$PUSHGATE_TARGETS"
  mkdir -p "$W/pg"
  printf '%s\n' "${tg[@]}" >"$W/pg/targets"
  echo "$PUSHGATE_CAP" >"$W/pg/cap"
  echo "$PUSHGATE_LOCAL_PORT" >"$W/pg/page-port"
  echo "$PUSHGATE_ENROLL_LOCAL_PORT" >"$W/pg/enroll-port"
  echo "https://$PGHOST:$PUSHGATE_ENROLL_HTTPS_PORT" >"$W/pg/enroll-origin"
  echo "https://$PGHOST:$PUSHGATE_HTTPS_PORT" >"$W/pg/origins"
  echo "$PGRP" >"$W/pg/rp"
  echo "$PUSHGATE_OPERATOR_OK" >"$W/pg/operator-ok"
  for d in targets cap page-port enroll-port enroll-origin origins rp operator-ok; do put "$W/pg/$d" "$PGE/$d" 644; done
  if [ -e "$HOSTKEY.pub" ]; then
    printf '%s %s\n' "$VM_IP" "$(cut -d' ' -f1,2 "$HOSTKEY.pub")" >"$W/pg/vm.known_hosts"
    put "$W/pg/vm.known_hosts" "$PGE/vm.known_hosts" 644
  else echo "would run: pin the VM's host key ($HOSTKEY.pub) in $PGE/vm.known_hosts"; fi
  # the pusher's own VM key, made as claude-push in its own folder (never the owner's key)
  if [ ! -e "$PGH/keys/vmfetch" ]; then
    change runuser -u "$PGU" -- /usr/bin/mkdir -p -m 0700 "${PGH#"$R"}/keys"
    change runuser -u "$PGU" -- /usr/bin/ssh-keygen -q -t ed25519 -N "" -C claude-push-vmfetch -f "${PGH#"$R"}/keys/vmfetch"
  fi
  [ "$(readlink "$PGLINK" 2>/dev/null)" = "$VMLIB/claude-push.py" ] || { [ -d "${PGLINK%/*}" ] || change mkdir -p "${PGLINK%/*}"; change ln -sfn "$VMLIB/claude-push.py" "$PGLINK"; }
  for u in "${PGUNITS[@]}"; do
    sed "s/@PUSHGATE_LOCAL_PORT@/$PUSHGATE_LOCAL_PORT/g" "$SRC/$u" >"$W/pg/$u"
    put "$W/pg/$u" "$SD/$u" 644
    pu=$((pu | PUT))
  done
  [ "$pu" = 0 ] || change systemctl daemon-reload
  [ "$pu" = 0 ] && [ "$DRY" = 0 ] || echo "$NAME: no not-apps line: claude-push.timer is a member of selfhost-apps.target (box-stop stops it and counts claude-push.service as its job); claude-push-web.service is a member; the path and socket units are not scanned"
  # a running page keeps its code and unit until it restarts: a change to either restarts it now
  cat "$SRC/claude-push.py" "$SRC"/claude-push-page/* | sha256sum | cut -d' ' -f1 >"$W/pg/code"
  put "$W/pg/code" "$STATE/claude-push.code" 644
  pu=$((pu | PUT))
  pg_free # the code and settings are in place: ticks may run again
  [ "$(systemctl is-enabled claude-push.timer 2>/dev/null)" = enabled ] || change systemctl enable --now claude-push.timer
  [ "$(systemctl is-enabled claude-push-web.socket 2>/dev/null)" = enabled ] || change systemctl enable --now claude-push-web.socket
  [ "$(systemctl is-enabled claude-push-web.service 2>/dev/null)" = enabled ] || change systemctl enable claude-push-web.service
  if [ "$pu" = 1 ]; then
    for u in claude-push-web.socket claude-push.path claude-push-web.service; do
      ! systemctl is-active --quiet "$u" || change systemctl restart "$u"
    done
  fi
  if [ "$PGPAGE" = unmapped ]; then
    pg_map change
    [ "$DRY" = 1 ] || [ "$(pg_judge | cut -d' ' -f1)" = ok ] || fail "Tailscale Serve port $PUSHGATE_HTTPS_PORT is not exactly the page's mapping after making it: tailscale serve status"
  fi
}

# The pusher's public key for the VM (setup.env), read as claude-push (its folder: a link it put there reaches
# only what that user may read) and checked to be one ed25519 key.
pg_pubkey() {
  PGPUB="$(runuser -u "$PGU" -- /usr/bin/head -c 200 -- "${PGH#"$R"}/keys/vmfetch.pub" 2>/dev/null | cut -d' ' -f1,2)" || PGPUB=""
  [[ "$PGPUB" =~ $PGKEY ]] && return 0
  [ "$DRY" = 1 ] || fail "${PGH#"$R"}/keys/vmfetch.pub is not one ssh-ed25519 key (nothing went to the VM)"
  PGPUB="ssh-ed25519 (made at install)"
}

# Install with PUSHGATE=off, and --uninstall (plan section 4): the page's Serve mapping first, only while it is
# exactly ours; then the units and the command. Kept: the users, /var/lib state, the settings in $PGE.
pg_remove() {
  local u i p=0 e
  for u in "${PGUNITS[@]}"; do [ ! -e "$SD/$u" ] || p=1; done
  [ "$p" = 1 ] || [ -e "$PGE/page-port" ] || [ -L "$PGLINK" ] || { pg_free; return 0; }
  if command -v tailscale >/dev/null; then
    read -r _ _ _ _ e <<<"$(pg_judge)"
    if [ "$e" = ours ] || [ "$e" = ours-funnel ]; then
      change tailscale serve "--https=$PUSHGATE_HTTPS_PORT" off
    elif [ "$e" = taken ]; then echo "$NAME: Tailscale Serve port $PUSHGATE_HTTPS_PORT points elsewhere (not the page): left as it is"; fi
  fi
  for u in claude-push.timer claude-push.path claude-push-web.socket claude-push-web.service; do
    [ ! -e "$SD/$u" ] || { [ "$(systemctl is-enabled "$u" 2>/dev/null)" != enabled ] && ! systemctl is-active --quiet "$u"; } || change systemctl disable --now "$u"
  done
  # a push under way ends first: a stop in the middle leaves its record 'unknown'. A run may take up to 30 min
  # (its unit's limit; a push alone 10), so after 2 min this stops, removing nothing more (the timer is already
  # off, so no new run starts) and this is run again later, with --uninstall on that path (triage fix 3, triage-2 fix 3).
  if [ "$DRY" = 0 ]; then
    for ((i = 0; i < 60; i++)); do [ "$(systemctl show -p ActiveState --value claude-push.service 2>/dev/null)" = activating ] || break; sleep 2; done
    [ "$(systemctl show -p ActiveState --value claude-push.service 2>/dev/null)" != activating ] ||
      fail "a push is under way (claude-push.service); run $([ "${UN:-0}" = 1 ] && echo 'sudo claude-vm-install --uninstall' || echo this) again in a few minutes"
  fi
  p=0
  for u in "${PGUNITS[@]}"; do [ ! -e "$SD/$u" ] || { change rm -f "$SD/$u"; p=1; }; done
  [ "$p" = 0 ] || change systemctl daemon-reload
  [ ! -L "$PGLINK" ] || change rm -f "$PGLINK"
  pg_free
  echo "$NAME: the push gate is off; kept: the users $PGU and $PGW, ${PGH#"$R"} (requests, events, keys), ${PGV#"$R"}, ${PGI#"$R"} and ${PGE#"$R"} (passkeys, settings); docs/claude-vm.md, Passkey push approval, says how to remove them"
}

# claude-vm-check, each minute with PUSHGATE=on (plan 1.9.6, 3.7-3.9): the Serve state judged as install judges it,
# the socket listening, the origin and RP as Tailscale names this box now; a leftover enroll mapping (no enroll
# holding its lock) removed; a missing page mapping made again (after a `serve reset` elsewhere), the state still
# bad that minute. Writes /run/claude-push-check/state (`ok <unix>` | `bad <code> <unix>`; the verifier refuses
# unless ok and under 180 s old) and last-bad (`bad <unix>`: requests made until then are refused) when bad, and
# again at the first ok after anything but a recent ok (a bad state, none after a reboot, garbled, or an ok over
# 3 min old: triage fix 1, triage-2 fix 2): a request made between the last bad sighting (or the last check) and
# that first ok was made while the page may not have been ours. The
# pusher's heartbeat (last-tick under 10 min) and a stuck inbox entry alert only.
pg_watch() {
  local p e rp host code="" now held=0 t
  [ -d "$PGC" ] || mkdir -m 755 "$PGC"
  [ ! -e "$PGLOCK" ] || flock -n "$PGLOCK" true || held=1
  read -r p e rp host _ <<<"$(pg_judge)"
  if [ "$held" = 0 ] && { [ "$e" = ours ] || [ "$e" = ours-funnel ]; }; then
    if timeout 30 tailscale serve "--https=$PUSHGATE_ENROLL_HTTPS_PORT" off >/dev/null 2>&1; then
      alert_once pushgate-enroll-left "a leftover passkey enroll mapping (Tailscale Serve port $PUSHGATE_ENROLL_HTTPS_PORT, no enroll running) was removed"
    fi
    read -r p e rp host _ <<<"$(pg_judge)"
  fi
  if [ "$held" = 0 ] && [ "$p" = unmapped ] && pg_map >/dev/null 2>&1; then
    alert_once pushgate-remapped "the approval page's Tailscale Serve mapping (port $PUSHGATE_HTTPS_PORT) was gone and was made again; approvals resume after the next minute's check"
  fi
  if [ "$p" != ok ]; then code="$p"
  elif [ "$e" != free ] && { [ "$held" = 0 ] || [ "$e" != ours ]; }; then code=enroll-port-$e
  elif ! systemctl is-active --quiet claude-push-web.socket; then code=socket-down
  elif [ "$(cat "$PGE/rp" 2>/dev/null)" != "$rp" ] || [ "$(cat "$PGE/origins" 2>/dev/null)" != "https://$host:$PUSHGATE_HTTPS_PORT" ]; then code=origins-stale
  fi
  now="$(date +%s)"
  if [ -z "$code" ]; then
    # the last check ok and at most 3 min ago (the verifier's 180 s), or this ok marks last-bad: a gap with no check
    # (the timer stopped, the box asleep) is a time no one watched the page (triage-2 fix 2)
    t="$(head -c 64 "$PGC/state" 2>/dev/null)" || t=""
    # (a time ahead of now, the clock gone back, counts as a gap too)
    [[ "$t" =~ ^ok\ ([1-9][0-9]{0,11})$ ]] && t=$((now - BASH_REMATCH[1])) && [ "$t" -ge 0 ] && [ "$t" -le 180 ] ||
      put "$PGC/last-bad" "bad $now"
    put "$PGC/state" "ok $now"
  else
    put "$PGC/last-bad" "bad $now"
    put "$PGC/state" "bad $code $now"
    alert_once pushgate-serve "the push gate's check is bad ($code): every approval is refused until it is ok again (docs/claude-vm.md, Passkey push approval; sudo claude-vm-install puts the page's mapping back)"
  fi
  systemctl is-active --quiet claude-push.timer || alert_once pushgate-timer "claude-push.timer is not running: no approved push goes out (sudo systemctl enable --now claude-push.timer)"
  t="$(stat -c %Y "$PGH/state/last-tick" 2>/dev/null)" || t=""
  [[ "$t" =~ ^[0-9]{1,12}$ ]] && [ $((now - t)) -lt 600 ] ||
    alert_once pushgate-tick "the push gate's pusher has not finished a run for over 10 min (journalctl -u claude-push)"
  [ ! -e "$PGH/state/inbox-stuck" ] || alert_once pushgate-inbox "the push gate's inbox holds an entry it cannot remove (sudo ls -la /var/lib/claude-push-inbox; tell Claude)"
}
