# sshd-apply (a123 plan D8, R1-2, R1-6): one sshd drop-in placed or removed only once the whole effective config
# with it is proven, so a change never locks the owner (or the box) out at sshd's next restart. Sourced, never run,
# by guest-setup.sh (VM) and install.sh / claude-vm.sh (box). SSHD_ROOT (tests only) prefixes every path.
#   sshd_apply DEST CAND   CAND a file, or "" to remove DEST (a *.conf in sshd_config.d). The caller's arrays:
#     SAME  -C specs whose `sshd -T` output must stay the same, once the IGN keys are left out
#     IGN   keys (sshd -T's lowercase names) left out of that compare
#     MUST  "spec|line" pairs: the line must be in `sshd -T -C spec` of the new config
#   Returns 0 (SA_DID=unchanged or applied) or 1 with one line "sshd-apply: FAIL: <why>" and nothing changed.
#   sshd_recover   an apply cut off between its swap and its reload (marker present) is undone: the old file back
#     (or DEST removed), sshd -t, reload, marker gone. Run first by every apply and by each caller's exit trap.
SA_R="${SSHD_ROOT:-}"
SA_ETC="$SA_R/etc/ssh" SA_VAR="$SA_R/var/lib/claude-vm"
SA_MARK="$SA_VAR/sshd-apply.pending" SA_OLD="$SA_VAR/sshd-apply.old"
SA_DID=""
sa_fail() { echo "sshd-apply: FAIL: $*"; return 1; }
# sa_t <config|""> <spec>: sshd -T of that config (the real one for "") for the spec, IGN keys left out.
sa_t() {
  local f=() k o
  [ -z "$1" ] || f=(-f "$1")
  o="$(sshd -T "${f[@]}" -C "$2" 2>&1)" || { printf '%s\n' "$o" | head -n 3; return 1; }
  for k in ${IGN[@]+"${IGN[@]}"}; do o="$(grep -v -- "^$k " <<<"$o")"; done
  printf '%s\n' "$o"
}
# sa_prove <config|""> <dir of the "now" outputs>: sshd -t, SAME equal to the saved outputs, MUST present.
sa_prove() {
  local f=() i s l o
  [ -z "$1" ] || f=(-f "$1")
  o="$(sshd -t "${f[@]}" 2>&1)" || { sa_fail "sshd -t refuses the config: $(head -n 1 <<<"$o")"; return 1; }
  i=0
  for s in ${SAME[@]+"${SAME[@]}"}; do
    o="$(sa_t "$1" "$s")" || { sa_fail "sshd -T -C $s failed: $(head -n 1 <<<"$o")"; return 1; }
    [ "$o" = "$(cat "$2/same-$i")" ] || { sa_fail "the effective config for $s would change: $(diff <(cat "$2/same-$i") <(printf '%s\n' "$o") | grep -m 1 '^[<>]')"; return 1; }
    i=$((i + 1))
  done
  for s in ${MUST[@]+"${MUST[@]}"}; do
    l="${s#*|}" s="${s%%|*}"
    o="$(sshd -T "${f[@]}" -C "$s" 2>/dev/null)" || { sa_fail "sshd -T -C $s failed"; return 1; }
    grep -qxF -- "$l" <<<"$o" || { sa_fail "the effective config for $s lacks '$l'"; return 1; }
  done
}
sshd_recover() {
  local d o
  [ -f "$SA_MARK" ] || return 0
  d="$(sed -n 's/^dest=//p' "$SA_MARK")" o="$(sed -n 's/^old=//p' "$SA_MARK")"
  case "$d" in
    "$SA_ETC"/sshd_config.d/*.conf) ;;
    *) echo "sshd-apply: WARN: ${SA_MARK#"$SA_R"} names '$d': left for a person"; return 1 ;;
  esac
  if [ "$o" = 1 ] && [ -f "$SA_OLD" ]; then cp -f "$SA_OLD" "$d.new" && mv -f "$d.new" "$d" || { echo "sshd-apply: WARN: could not put ${d#"$SA_R"} back"; return 1; }
  elif [ "$o" = 0 ]; then rm -f "$d"
  else echo "sshd-apply: WARN: ${SA_MARK#"$SA_R"} without its saved copy: left for a person"; return 1; fi
  rm -f "$d.new"
  sshd -t >/dev/null 2>&1 || echo "sshd-apply: WARN: sshd -t refuses the config after the undo"
  systemctl try-reload-or-restart ssh.service >/dev/null 2>&1 || echo "sshd-apply: WARN: ssh.service did not reload after the undo"
  rm -f "$SA_MARK" "$SA_OLD"
  echo "sshd-apply: an interrupted change of ${d#"$SA_R"} was undone"
}
sshd_apply() {
  local dest="$1" cand="$2" t i s n old=0 rc=0
  SA_DID=""
  case "$dest" in "$SA_ETC"/sshd_config.d/*.conf) ;; *) sa_fail "$dest is not a drop-in of $SA_ETC/sshd_config.d"; return 1 ;; esac
  sshd_recover || { sa_fail "an earlier change is pending (${SA_MARK#"$SA_R"})"; return 1; }
  if [ -z "$cand" ]; then [ -e "$dest" ] || { SA_DID=unchanged; return 0; }
  elif cmp -s "$cand" "$dest"; then SA_DID=unchanged; return 0; fi
  n="$(grep -cxF 'Include /etc/ssh/sshd_config.d/*.conf' "$SA_ETC/sshd_config")" || n=0
  [ "$n" = 1 ] || { sa_fail "$SA_ETC/sshd_config has not exactly one 'Include /etc/ssh/sshd_config.d/*.conf' line"; return 1; }
  t="$(mktemp -d "$SA_ETC/.sshd-apply.XXXXXX")" || { sa_fail "cannot make a temp folder in $SA_ETC"; return 1; }
  mkdir "$t/d" "$t/now"
  sed "s|^Include /etc/ssh/sshd_config.d/\*\.conf\$|Include $t/d/*.conf|" "$SA_ETC/sshd_config" >"$t/sshd_config"
  for s in "$SA_ETC"/sshd_config.d/*.conf; do [ ! -f "$s" ] || [ "$s" = "$dest" ] || cp -p "$s" "$t/d/"; done
  [ -z "$cand" ] || cp "$cand" "$t/d/${dest##*/}"
  i=0
  for s in ${SAME[@]+"${SAME[@]}"}; do
    sa_t "" "$s" >"$t/now/same-$i" || { sa_fail "sshd -T -C $s fails on the config in place: $(head -n 1 "$t/now/same-$i")"; rm -rf "$t"; return 1; }
    i=$((i + 1))
  done
  sa_prove "$t/sshd_config" "$t/now" || { rm -rf "$t"; return 1; }
  mkdir -p "$SA_VAR"
  if [ -e "$dest" ]; then old=1; cp -p "$dest" "$SA_OLD" || { sa_fail "cannot save ${dest#"$SA_R"}"; rm -rf "$t"; return 1; }; fi
  # the saved copy first, then the marker naming it, each on disk before the swap (a power cut undoes it at the next run)
  [ "$old" = 0 ] || sync "$SA_OLD" 2>/dev/null || true
  printf 'dest=%s\nold=%s\n' "$dest" "$old" >"$SA_MARK" || { sa_fail "cannot write ${SA_MARK#"$SA_R"}"; rm -f "$SA_OLD"; rm -rf "$t"; return 1; }
  sync "$SA_MARK" 2>/dev/null || true
  if [ -z "$cand" ]; then rm -f "$dest" || rc=1
  else { cp "$cand" "$dest.new" && chmod 644 "$dest.new" && mv -f "$dest.new" "$dest"; } || rc=1; fi
  [ "$rc" = 0 ] && sa_prove "" "$t/now" || rc=1
  [ "$rc" = 0 ] && { systemctl try-reload-or-restart ssh.service || { sa_fail "ssh.service did not reload"; rc=1; }; }
  rm -rf "$t"
  if [ "$rc" != 0 ]; then sshd_recover >/dev/null; sa_fail "${dest#"$SA_R"} kept as it was"; return 1; fi
  rm -f "$SA_MARK" "$SA_OLD"
  SA_DID=applied
}
