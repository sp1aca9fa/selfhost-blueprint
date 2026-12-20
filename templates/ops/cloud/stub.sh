# setup version 1
# The "Setup script" of the Default cloud environment (A79): paste this whole file there. A finished machine is kept
# for days, a failed one too: raise the number above and save, and the next session builds a new one.
H="${CLOUD_HOME:-/root}" D="${CLOUD_DIR:-/opt/selfhost-blueprint}" step="no copy of the blueprint from GitHub"
for i in 1 2 3; do
  rm -rf "$D"
  timeout 60 git clone -q --depth 1 -b main https://github.com/sp1aca9fa/selfhost-blueprint "$D" && step="" && break
done
[ -n "$step" ] || bash "$D/templates/ops/cloud/setup.sh" "$H" || step="the blueprint's setup.sh did not run"
if [ -n "$step" ]; then
  mkdir -p "$H/.claude"
  echo "cloud setup: FAILED: $step" >"$H/.claude/cloud-setup-status"
  printf '%s\n' "<!-- selfhost-blueprint cloud setup -->" "Cloud setup FAILED: $step. Say so first. Push nothing. Way out: raise the number in the first line of the setup script, save, start a new session." >"$H/.claude/CLAUDE.md"
fi
exit 0
