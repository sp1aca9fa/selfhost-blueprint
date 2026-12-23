# The home server

All of an app runs on one small always-on machine at home (a mini PC with a low-power CPU uses
about 6-10 W): the web app, the database (a local SQLite file), the scheduled jobs, and anything
that needs a home connection. Several apps share the box. Each app's own `docs/home-server.md` or
`docs/setup.md` has its specific steps; this is the common ground. Parts to replace are in
`<<CAPITALS>>`.

## 1. The box

- Ubuntu Server LTS. `sudo apt update && sudo apt full-upgrade -y`;
  `sudo timedatectl set-timezone <<YOUR_ZONE>>` (for example `Asia/Tokyo`). Security updates
  install themselves (`/etc/apt/apt.conf.d/20auto-upgrades`).
- ssh with a key from the main PC (`ssh-keygen`, `ssh-copy-id`), then key-only logins:
  `PasswordAuthentication no` and `KbdInteractiveAuthentication no` in
  `/etc/ssh/sshd_config.d/10-keys-only.conf` (check the key works first). An ssh host alias on
  the main PC (`~/.ssh/config`: `Host <<ALIAS>>`) is what the PC's scripts use.
- Reserve the box's addresses in the router. Prefer a cable (a netplan file with
  `route-metric: 100` makes the cable preferred and Wi-Fi the fallback; `sudo netplan try`
  undoes itself if ssh drops). On Wi-Fi, turn its power saving off; Claude's VM install adds a
  Wi-Fi watchdog (section 10).
- In the BIOS: "Restore on AC power loss", so the box comes back after a power cut.
- Remove what you do not use (an old Docker with an admin page open on the network, for example).

## 2. Node, the code, the data (per app)

- Node with nvm, the version the repo names in `.nvmrc` (`nvm install`, `corepack enable`; pnpm
  comes from `packageManager`). The services run Node through a stable link, so a new Node needs
  no unit change:
  `ln -sfn "$(dirname "$(dirname "$(nvm which default)")")" ~/.local/share/<<APP>>/node`.
- The code in `~/code/<<APP>>`: a read-only deploy key on GitHub per repo (write access off), an
  ssh host alias each (`Host github-<<APP>>-private`), clone, point the private submodule at its
  alias, `pnpm install`.
- Data in `~/.local/share/<<APP>>/` (database, `backups/`), logs and locks in
  `~/.local/state/<<APP>>/`. `.env` in the repo with `AUTH_SECRET` (keep it in a password
  manager too: a restored database needs the same one), plug-in keys, `HEALTHCHECK_URL`.

## 3. Services

From each repo's `ops/systemd/` templates (replace `<user>`), into `/etc/systemd/system/`:

- `<<APP>>-app.service`: the web app on `127.0.0.1:<<PORT>>` only (the address in section 4
  brings the outside in). `Restart=on-failure`.
- `<<APP>>-daily.timer` + `.service`: an hourly check that runs the day's job once when it is due
  (`OnCalendar=*-*-* *:<<MINUTE>>:00`, `Persistent=true`, so a missed hour runs at boot). Jobs
  are idempotent and catch up on every missed day.
- `<<APP>>-update.timer` + `.service`: the self-update every 5 minutes (section 7).
- Share the box politely: `Nice=10` and a `CPUQuota=` on jobs; give each app its own port and its
  own minute in the hour, so two apps' jobs do not start together.

`sudo systemctl daemon-reload && sudo systemctl enable --now <<APP>>-app.service <<APP>>-daily.timer <<APP>>-update.timer`.

| App | Port | Job minute |
|---|---|---|
| <<APP>> | <<PORT>> | <<MINUTE>> |

(Keep this table in the private notes for the owner's apps.)

## 4. The address (Tailscale)

- Tailscale on the box and on every device. `tailscale serve --bg <<PORT>>` gives
  `https://<<MACHINE>>.<<TAILNET>>.ts.net` to tailnet devices only: no router port opened, a
  changing home IP does not matter. Preferred.
- `tailscale funnel` publishes to the whole internet; only when someone outside the tailnet must
  reach it. Several apps: one HTTPS port each (`--https=8443`).
- A `tailscale funnel reset` clears every app's mapping: a watchdog that resets must set the other
  apps' mappings up again (from `.env`, never hardcoded).
- Claude's VM push approval (claude-vm.md, "Passkey push approval"), when `PUSHGATE=on`: Serve port 9443
  goes to the approval page on local port 917, always; Serve port 9444 to local 918 only while
  `claude-push enroll` runs. Tailnet only, never Funnel. Local 917 and 918 are below 1024 so no ordinary
  user can take them. Its install refuses while Tailscale has an operator user (one who may change Serve
  without sudo) unless `PUSHGATE_OPERATOR_OK` names exactly that user; a `serve reset` or `funnel reset`
  removes the page's mapping too (its minute check alerts; `sudo claude-vm-install` puts it back).

## 5. Watching from outside

Nothing on the box can report that the box is down.

- **Heartbeat**: each daily job pings healthchecks.io (`HEALTHCHECK_URL`) only after full
  success; a missing ping raises the alarm by email or Discord. Check after setup that pings
  arrive (a ping that silently fails looks like a working setup). Node gives each connection
  attempt only 250 ms by default; far hosts need more (the SDK's HTTP client raises it to 1 s).
- **Admin alerts** (Discord webhook, Telegram bot) for failed runs and updates, at most once a day
  per kind.

## 6. Backups

- Each daily job ends with a backup: a consistent snapshot (`VACUUM INTO`), SQLite's integrity
  check, gzip, written whole or not at all, named `<<APP>>-YYYY-MM-DD.db.gz` (the server's date).
  Kept: the newest 30 days plus the first of each month for 12 months.
- Off the box: the main PC pulls them over ssh ([main-pc.md](main-pc.md)). A backup only on the
  box does not survive losing the box.
- Restore only into a new, empty database, never over an existing one; then migrate, check health,
  and let the jobs refetch the days after the backup.

## 7. Updates

`ops/update-server.sh --auto` (the update timer): when GitHub has new commits, it pulls both repos
(main and private submodule), installs the `.nvmrc` Node if new, installs packages, migrates
(add-only migrations, so going back needs no down-migration), builds, restarts the app and checks
it answers. Never while a job runs. When a step fails it goes back to the version before, keeps
that running, tells the admins, and does not retry that version until a newer push. A repo with
uncommitted changes is not updated. The restart needs a sudoers rule allowing only
`systemctl restart <<APP>>-app`.

It updates only to a commit GitHub CI passed on (`ops/ci-status.sh <sha>` reads the commit's check
runs, and counts a green one only from a push to `main` whose own run ended green; no token for a
public repo), and to exactly that commit even when a later one arrived meanwhile. The main repo's `origin` must say `github.com`: clone a public repo from its https
address, which needs no key. With an ssh host alias as origin, the script answers `unknown` for
every commit and the server never updates (the private submodule's alias is fine). While CI
runs, or when GitHub gives no usable answer (no network, an error, its rate limit), nothing
changes and the next tick asks again, logging once per commit and status; after 24 hours without
an update (counted from the server's own commit, so newer pushes do not restart it; an update or
a reported failure does) the admins are told once, and once more when the wait moves from CI to
a process check with no run (`missing`) or no answer. A failed CI run is treated like a failed
update, at once (not retried until a newer push, admins told with its own text, step `ci`; an
alert no channel took is tried again at each check until sent). After a passing re-run of CI, or
of the process check, on that commit, run the script by hand or delete
`~/.local/state/<<APP>>/update-failed`. A commit CI never runs
on (`[skip ci]`, `paths-ignore`, a disabled workflow) is never installed automatically. The private
submodule is not gated (CI does not check it out). Where the repo runs the process check (`ci.md`,
"Process check"), the same answer must show that push's process run green too: a red one is
handled like a failed CI run (step `process`), and none waits with the 24-hour alert
(`--gate process`; what a project adopting the gate changes: `ci.md`, "Adding it to a project").
By hand, the script prints both statuses as warnings and updates anyway.
`<<APP>>_UPDATE_REQUIRE_CI=0` turns both gates off for a fork without CI. See `ci.md`.

Push order matters (the main repo's commit names a submodule commit the server must be able to
fetch), so the private submodule goes first ([repo-layout.md](repo-layout.md), Pushing).

### The box itself: the reboot window

Ubuntu's unattended-upgrades installs security fixes, but a fixed kernel or library is in use only
after a reboot or restart. `templates/ops/box/` (one copy per box, not per app) reboots the box in a
morning window when needed and nothing is busy, and tries a new kernel once before keeping it.

- `reboot-window.timer` runs from 04:30 to 06:00 every 15 minutes (the box's time). A reboot is
  needed when a package asks, needrestart lists a service on an old library (none restarts alone;
  needrestart failing or over 5 minutes: an alert, no reboot for it), a newer kernel is installed than the one running
  (seen also after a power cut), or the running kernel is marked bad (then back to the kept kernel).
- Busy: an app job or apt runs, a backup pull runs (`rsync --server`), or something holds dpkg's or
  apt's lock files or `/run/selfhost-box/backup-pull.lock`, or `boot-check` has not started since
  the last boot (so its snapshot stays the one from before; up over 30 minutes without it: an
  alert, since boot-check never ran). Busy means no reboot; the next run tries
  again. The reboot goes through `box-stop` (section 8), which checks again right before it. No
  reboot for 3 days while one is needed (or the new kernel waiting 3 days): an alert.
- A new kernel boots once on trial, armed by 05:30. After every boot `boot-check` (up to 8 minutes)
  keeps it as GRUB's default only when Tailscale runs, the Serve config is the one from before the
  reboot, every Serve target and app that answered or was active then is so again, and no system
  unit newly failed. Otherwise the kernel is marked bad (`/var/lib/selfhost-box/kernels-bad`; delete
  its line to allow it again) and the box goes back to the kept kernel at once. A trial kernel that
  panics (`panic=10`), hangs (the hardware watchdog), lands in emergency or rescue mode or has no
  verdict 25 minutes after boot reboots; GRUB then boots the kept kernel.
- A trial needs `GRUB_DEFAULT=saved` (the installed drop-in sets it), `/boot` on ext4 or FAT with no
  LVM, RAID or encryption under it (GRUB must write `grubenv`), `panic=10`, Tailscale running and an
  active hardware watchdog (not softdog; driver `BOX_WATCHDOG_MODULE`, loaded early even if
  blacklisted), and it is armed by 05:30. Without them: no trial, an alert each day naming why (too
  late in the day: none; the next morning tries again). The box still reboots only when services run
  old libraries and the block is Tailscale stopped or logged out (tailscaled itself down: the
  snapshot fails, an alert, no reboot), the watchdog or the hour, never GRUB: into the kept kernel
  (the running one and GRUB's saved default, no one-shot entry set; checked again right before the
  reboot), at most once a day (`/var/lib/selfhost-box/kept-reboot`). Each such reboot is alerted
  right before it, naming that kernel and why the new one waits (also when too late; healthchecks
  not answering: sent after the boot; the reboot failing: dropped, the failure alerted instead).
  Observe mode's alert names this plan.
- Alerts go to one healthchecks.io check (`BOX_HC_UPDATES_URL`; period 1 day, grace 2 days): each
  quiet run pings it, an alert goes to its `/fail` with the text. An alert not taken waits in the folder
  `/var/lib/selfhost-box/alerts-pending/` and is sent again at every run; no ping meanwhile.

Install: `sudo templates/ops/box/install.sh --dry-run` (a fresh box: it reads `box.conf.example`),
then without `--dry-run`, which writes `/etc/selfhost-box/box.conf` from the example: set the URL
there and run it again. Install and `--check` ping the check's `/log` and stop if it is not taken.
Reboot once (the watchdog and GRUB settings start then); `sudo reboot-window --check` then says `OK`
or why no trial is possible. For the first week `BOX_WINDOW_DRY_RUN=1` (as install writes it; no
line means 0, which reboots) only reports (no ping on a day a reboot is due, an alert from the
third); after it, set 0 yourself (nothing switches it; another value: no reboot, an alert).
`sudo reboot-window --now` reboots now when needed and idle. Undo:
`sudo /usr/local/lib/selfhost-box/install.sh --uninstall` removes it all but `box.conf` and the
state folder; it refuses while a kernel marked bad is there.

Not seen: a job started by hand or by an app from a unit outside `/etc/systemd/system`, a template
instance not joined by name, a pull or apt started in the last second before the reboot (after such
a cut apt run: `sudo dpkg --configure -a`). Not caught (fix by hand): a kernel that hangs before
systemd starts the watchdog, or a rewritten initrd or rebuild of the kept kernel's version (no
trial, no way back): the power button; hung again, a screen and keyboard to pick an older kernel in
GRUB's "Advanced options" (shown 5 s after a failed boot), then mark the hung one bad:
`echo <hung version> | sudo tee -a /var/lib/selfhost-box/kernels-bad && sudo boot-check --commit-running`.
An app that crash-loops after its first check passed leaves the box up: restart or roll it back.

## 8. Turning it off

`sudo box-stop --poweroff` (or `--reboot`, or `--stop-only` to keep the box on) stops every app on
the box safely; it is installed with the reboot window (section 7). It stops the app timers and
apt's timers, waits up to `--wait` minutes (default 15; it says until when) for running jobs and apt, asks before
stopping a job still running (no terminal means no; apt never), stops the apps, syncs, then acts.
Any abort starts again what it stopped; exit 75 means something still ran. `--dry-run` shows the
steps; `--check` shows what it found or why it refuses.

The apps are the units joined to `selfhost-apps.target`; the jobs are what their timers start and
joined `Type=oneshot` services (waited for, stopped only after a yes). A unit joins with
`WantedBy=selfhost-apps.target` in its `[Install]` (the timer templates have it; add it to
`<<APP>>-app.service`), then `systemctl enable`; for one already enabled:
`sudo systemctl add-wants selfhost-apps.target <unit>`. box-stop refuses while a unit file in
`/etc/systemd/system` is neither joined nor a job, since a forgotten app could be cut mid-job: join
it (for a service a timer starts, the timer; box-stop names it), or name a unit that is not an app
(one a line) in `/etc/selfhost-box/not-apps`. Template instances (`name@x.service`) are not checked:
join each by its full name.

Claude's VM (section 10): its install lists its own units in `not-apps` (the guard, its checks,
the bundle, the backups check, the Wi-Fi watchdog) and joins the branch sync's timer to the target, so box-stop waits for a
running sync and leaves the VM and its guard on; a reboot or power-off then shuts the VM down
cleanly (`libvirt-guests`). With the push approval on, `claude-push.timer` (its job
`claude-push.service`, waited for) and the page `claude-push-web.service` join the target too, with no
`not-apps` line; `claude-push.path` stops with its timer, and the page's socket stays on (a visit while
stopped can only leave an approval for after the restart).

`ops/safe-shutdown.sh` still works and calls `box-stop --poweroff` (`--no-poweroff` means
`--stop-only`; `--also` is no longer needed).

## 9. The machine's own record

The owner's real values (host alias, addresses, tailnet name, ports, which apps run, quirks met)
go in each app's private `ops/notes.md`, never in public docs.

## 10. Claude's VM

A virtual machine (the VM, or guest; the box is its host) on the box where Claude Code sessions work
on the repos while the main PC is off, started from the phone. This section is the overview, the
owner's routine and what to do when something trips; how each part is built, the conf and the install
are in [claude-vm.md](claude-vm.md). The files are in `templates/ops/claude-vm/`. Its settings are in
`/etc/selfhost-box/claude-vm.conf` (claude-vm.md section 2); `<VM_NAME>` below is its `VM_NAME`
(`claude-vm` unless changed; `sudo virsh list --all` shows it). Commands run on the box as the owner,
over ssh from the PC or the phone, unless they say otherwise. "Tell Claude" means: open a Claude Code
session on the main PC in the blueprint repo and paste the alert or output unchanged.

**What runs where.** The box runs the VM (with libvirt, capped below the apps) and everything that
watches or carries its work: the guard, a check every minute, a daily bundle (a git copy of every
branch in the VM, kept on the box), the branch sync and `box-push`. The VM holds Claude's sessions
(user `claude`) and its own clones of the repos in `/etc/claude-vm/repos.conf` (private submodules
included; the branch sync covers each), each private one read through a read-only GitHub deploy key;
a session server runs only for those in `RC_REPOS`; never the apps' data, their `.env` files or a key that writes to GitHub.
Claude's work reaches GitHub only through `box-push`, run by the owner, or through the branch sync to
the main PC, where it is merged as usual.

**The walls.** A host wall on the box keeps the VM off the box's ports, the home network, the router
and the tailnet; a guest wall in the VM refuses every private address too, so either alone keeps it
off the box and the home network. The fence: the VM's DNS answers only the names in `ALLOW_DOMAINS`
(Anthropic, claude.ai and claude.com, GitHub, npm, Node, Ubuntu) and the host wall lets out only the
addresses those answers gave; everything else is refused and counted. Inside the VM each session's
tools also run in Claude Code's own sandbox. A host wall that changes is reloaded within a minute,
with an alert.

**Sign-in and the phone.** Login mode (the owner's choice): the full Claude sign-in in the VM, and one
Remote Control server per repo (`claude-rc@<repo>`), which the Claude app on the phone lists by the
repo's name to start a session in. Token mode instead keeps a long-lived token and sessions in tmux (a
terminal that stays open) reached over ssh. For ssh from the phone: Tailscale and Termius on the
phone, a key made in Termius, its public line pasted into `claude-vm add-phone-admin-key` on the box
(it opens the owner's box account; keeping one is G62).
With `SIGNIN_PROXY=on` (built, off until reviewed) the sign-in stays on the box in a proxy and the VM
holds only fakes: `sudo claude-vm signin` and `signout` then run on the box ([claude-vm.md](claude-vm.md)
section 11). It needs login mode; the box wall then opens the proxy's port to the VM alone. Switching
off: the install stops the proxy, and `sudo claude-vm signout` ends the sign-in it still holds.

**Claude's terminal (A123).** In login mode with `SIGNIN_PROXY=on`, the same Claude Code as on the PC (every
slash command, the status line) in a terminal that stays open, one per repo (`claude-term@<repo>` in the
VM), on the phone and the PC at once. The phone logs in to the box as `claude-phone`, whose one command
hops on to the VM's attach; its key, pasted into `sudo claude-vm add-phone-key`, opens only that: no
shell on the box or in the VM, no forwarding, Tailscale only. A key is in one route only: one already
admin is refused (`make a second key in Termius for Claude's terminal; nothing added`). In the terminal,
`!` and an editor are refused outside Claude's sandbox. Verify checks it on its own `verify: term:` lines,
which never fail verify; `enable` starts it only when they passed and the route is on, else says `the phone
terminal stays off: verify's term checks did not pass (<reason>)` or `the phone terminal stays off: the phone
route is off or not yet set up by sudo claude-vm-install`. Detail: [claude-vm.md](claude-vm.md) section 5.

**The guard.** Catches a stolen sign-in. Inside the VM, its audit system (run by root) records who
reads the sign-in, any read of another program's memory and changes to the walls, the audit rules and
Claude Code, and streams that to `claude-vm-guard` on the box. A trip (any sign that something other
than Claude Code read the sign-in, read another program's memory, changed the walls, the audit rules,
the guard or Claude Code, or cut the guard's stream; thresholds in claude-vm.md section 6) stops the VM
within seconds and sends the alert "Claude VM stopped: <why> ... Do now: claude.ai, Settings, sign out
of all devices" to the phone (through healthchecks.io, `GUARD_HC_URL`). Weaker signs alert at most once
a day per kind. The VM does not start while the guard is down or a trip stands. An install that
changes the audit rules reboots the VM under the guard's mark to load them, at every install until the
VM's reboot-pending mark is gone (on an enabled VM the install fails instead and names
`sudo claude-vm verify`); verify fails while it stands.

**Verify and enable.** `sudo claude-vm verify` (about 20 minutes; the phone's sessions are off
meanwhile) attacks or drills the walls, planted settings and plugins, `box-push`, the sync, a reboot
and each tripwire, then trips the guard once for real (that trip sends no sign-out alert: nothing to
do). It ends `verify: PASS (n of n)` or `verify: FAIL <check>`. `sudo claude-vm enable` within an hour
of a pass starts the sessions for good (later: verify again). An install or `apply-loadtest` that
changes the VM's setup stops the sessions and says so: verify and enable again.

**What runs by itself.**

| When | What | Alerts (to the phone, through healthchecks.io) |
|---|---|---|
| always | `claude-vm-guard` | a trip (`GUARD_HC_URL`) |
| every minute | `claude-vm-check`: walls, VM up, sign-in, sessions, bundles' age, the sync, the other timers | `VM_HC_URL`, most once a day per kind; a branch held (trust path or tip) at once |
| every minute | `claude-vm-sync` (box) and `pc-box-sync` (PC): branches both ways, GitHub's main into the VM | through `claude-vm-check` after an hour failing |
| 02:30 | `claude-vm-bundle` | a branch skipped, a FAIL, or no new bundle in 36 h |

The VM's install also puts three box jobs in place (claude-vm.md section 10): `wifi-watchdog` restarts
Wi-Fi after 7 minutes without the router and reboots the box after 17; `backups-check` (12:30) alerts
on the apps' backups; `cloud-rules-check` (12:45) alerts, at `RULES_HC_URL`, when GitHub's rule for cloud sessions is off or changed.

**The owner's routine.** Tasks move on branches named by place: `pc/<task>` made on the PC, `vm/<task>`
in the VM (the PC's side of the sync is installed once, claude-vm.md section 9).

| What | How |
|---|---|
| First install, or after a new VM (about an hour, in order) | Copy `templates/ops/claude-vm/` to the box (scp); `sudo <copy>/install.sh --dry-run`, then `sudo <copy>/install.sh` (it prints one deploy key per private repo: add each on its GitHub page, write access off); `claude-vm setup-repos`; `claude-vm signin`, then once `claude-vm rc-first` (answer y, wait for the address, Ctrl-C; token mode: `claude-vm set-token`); `sudo claude-vm verify`; `sudo claude-vm enable` |
| Look at it | `claude-vm status`; `claude-vm sync-status`; `sudo claude-vm-guard status` |
| Claude's terminal: add the phone's key (once per phone) | a second key in Termius (not the admin one); `sudo claude-vm add-phone-key`, paste its public line: `added phone key SHA256:... (Claude's terminal only)` |
| Claude's terminal from the phone | Termius host: the box's Tailscale name, port 22, user `claude-phone`, that key, no jump host, no agent forwarding; on the first connect compare the host key with `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the box. A repo menu (`repo number: `) or, with one repo, Claude Code. `Ctrl-b d` detaches, `Ctrl-b c` starts another session |
| Claude's terminal from the PC | `ssh -t box claude-vm term <repo>`: the same screen as the phone |
| Hand a task to the VM | on the PC, a branch `pc/<task>`, committed: within a minute it is `box/pc/<task>` in the VM |
| Take a task back from the VM | it arrives on the PC by itself as `box/vm/<task>`: a session on the PC merges it as usual. A held one (it changes Claude's settings, `CLAUDE.md` or the like) comes only as a text in `~/.local/state/pc-box-sync/review/<repo>/<task>.txt`: tell Claude |
| Push a VM branch straight to GitHub | `box-push <repo> vm/<task>` (`<repo>` as in `repos.conf`), read the commits, type `yes`; a refused one goes through the PC instead |
| After signing out of all devices | `claude-vm signin` (`sudo claude-vm signin` with `SIGNIN_PROXY=on`; token mode: a new token, `claude-vm set-token`) |
| After a change to the scripts | the first row's copy and `install.sh` again; a conf change alone: `sudo claude-vm-install`. If it ends saying to run verify, verify and enable |
| Stop or reboot the box | `sudo box-stop --reboot` or `--poweroff` shuts the VM down cleanly; `--stop-only` leaves it running (section 8) |

**When something trips.**

| Alert or message | What to do |
|---|---|
| "Claude VM stopped: no word from the VM for ... s" (silence: mostly the box or the VM stalled) | `sudo claude-vm start`, on the box (from the phone: Termius, the box's own window). Only if the alert also says to sign out of all devices: do that first, and the sign-in the alert names after. If it refuses, it prints the steps (docs/claude-vm.md section 6). |
| "Claude VM stopped: ... sign out of all devices", any other reason | 1. At claude.ai, Settings, sign out of all devices. 2. The reset first copies the VM's logs (a few minutes); if it asks whether to go on without them, answer `y` only after telling Claude. 3. If the reason names the sign-in, memory, a guard file, Claude Code, the wall or the audit rules, or you cannot tell: `sudo claude-vm-guard reset --rebuild` (a new VM, then the first-install row from `setup-repos` on, about an hour; the old disk is kept aside with any work not yet bundled: tell Claude to recover it). If it names the stream, the fence or the guard itself: `sudo claude-vm-guard reset`, then `sudo claude-vm start`, then `claude-vm signin` (`sudo claude-vm signin` with `SIGNIN_PROXY=on`). |
| A weak alert (a refused name, refused packets, a kernel module) | Nothing stops. The same one two days in a row: tell Claude. |
| "wall reloaded" | Expected while `claude-vm verify` runs. At any other time: tell Claude. |
| VM down | If the alert says paused: free disk space on the box (`df -h`), then `sudo virsh resume claude-vm`. Else `sudo claude-vm start`; it starts the guard too, and refuses after a trip for anything but silence: tell Claude with `sudo claude-vm-guard status` and `sudo claude-vm-guard incident` (what happened, oldest first). |
| "evidence copy failed", "nothing was copied" or "box journal was not copied" | Nothing stops; the trip itself is in the guard's record. "Nothing was copied": the box is short of room (under 2 GB free, or the incident folders past `INCIDENTS_MAX_GB`); free some before the reset, which then copies the VM's logs. Tell Claude. |
| Sign-in or token gone | `claude-vm signin` (`sudo claude-vm signin` with `SIGNIN_PROXY=on`; token mode: `claude-vm set-token`). |
| Phone lost or stolen | `sudo claude-vm phone-off` (ends `phone route: off`; the box half goes first, so the phone's key stops working even while the VM does not answer). A `FAIL` saying the box half is off: run it again once the VM answers. A `FAIL` saying the box half is not off: run it again; if it names `sudo mv ... /root/`, run that first, then tell Claude. If it kept an admin key: remove its `phone` line from `~/.ssh/authorized_keys` (`claude-vm status` lists it as `phone admin key SHA256:...`). A new phone: `sudo claude-vm phone-on`, `sudo claude-vm-install`, `sudo claude-vm verify`, `sudo claude-vm enable`, then `sudo claude-vm add-phone-key` with its key |
| `the phone terminal stays off: verify's term checks did not pass (...)` (from `enable`) | Remote Control runs as usual; tell Claude with the `verify: term:` lines. |
| `the phone terminal stays off: the phone route is off or not yet set up by sudo claude-vm-install` (from `enable`) | Expected after `phone-off` or with `SIGNIN_PROXY=off`. To bring it back: the new-phone steps in the row above. Otherwise: `sudo claude-vm-install`, `sudo claude-vm verify`, `sudo claude-vm enable`. |
| `phone route turned off by this install (...)` (from `claude-vm-install`) | Expected when you ran `phone-off` or turned `SIGNIN_PROXY` off. After turning it back on, add the phone's key again with `sudo claude-vm add-phone-key`. |
| "the box's Claude sign-in was refused by Anthropic" (`SIGNIN_PROXY=on`) | `sudo claude-vm signin`. |
| "claude-signin-proxy.service is not running" or "the sign-in proxy logged: ..." | Tell Claude with `sudo claude-vm status`. |
| "the sign-in proxy's certificate authority ends in N days" | `sudo claude-vm-install` (it makes a new one and gives it to the VM). |
| "the VM's direct web way is still open: sudo claude-vm-install" (`SIGNIN_PROXY=on`) | `sudo claude-vm-install` (it runs the VM's setup with the proxy and closes the direct way). The same alert the next day: tell Claude with `sudo claude-vm status`. |
| "ALARM: the old sign-in was not ended upstream" (from `sudo claude-vm signin`) | At claude.ai, Settings, sign out of all devices, then `sudo claude-vm signin` again; tell Claude. |
| "ALARM: the VM's own sign-in was not ended upstream" (from `sudo claude-vm signin`) | Nothing changed. Tell Claude with the lines above it; run `sudo claude-vm signin` again later. |
| "ALARM: the sign-in was not ended upstream" (from `sudo claude-vm signout`) | The proxy stays stopped and the sign-in is kept. Tell Claude with the lines above it. |
| "the sign-in proxy's CA ... is not exactly one PEM certificate" (from `sudo claude-vm-install`) | Tell Claude; it removes the file and the next install makes a new CA. |
| Sessions restarting, bundles old, a sync direction failing | Tell Claude with `claude-vm status` or `claude-vm sync-status`. |
| A branch skipped by the bundle (named) | tell Claude in the VM to split it or delete it there (`box-push` refuses a branch over `PUSH_MAX_MB` too); a delete that fails: as the next row |
| A branch that waits for a rebase on main | tell Claude in the VM to rebase it on main, or delete it if it holds no work. If that session reports "packed-refs: Device or resource busy" (the branch's ref is in packed-refs, which a session cannot rewrite, so it cannot delete it), run `claude-vm drop-branch <repo> <branch>` on the box (it prints the commit the branch held) |
| Sync: "main's project settings set what Remote Control's sessions would run outside the sandbox" | Tell Claude: a PC session removes the keys it names from the main branch's `.claude/settings.json`; then `claude-vm sync <repo>`. |
| `verify: FAIL <check>` or a `cause:` line | Do not enable; tell Claude (a retry gives the same). |
| Setup stops on a git folder "not the folder recorded", or says snapd is back | Tell Claude; do not run `forget-gitdir` or a rebuild alone. |
| A backups-check alert | Run the `chmod 700` line it prints, if any; otherwise tell Claude. |
| A cloud-rules-check alert | If it says the rule failed, or changed and that was not you: disconnect GitHub at claude.ai/customize/connectors (the phone works), look at each repo's Deploy keys, then tell Claude. Otherwise tell Claude. |
| The box rebooted by itself | Between 04:30 and 06:00: the reboot window (section 7), nothing to do. At another time: likely the Wi-Fi watchdog, after 17 minutes without the router; check the router. |

What the guard does not cover (root inside the VM, the allowed services as exits, the sessions' own
sign-in pass) is in [claude-vm.md](claude-vm.md) section 11. Undo it all: `sudo claude-vm-install
--uninstall` (section 12 there).
