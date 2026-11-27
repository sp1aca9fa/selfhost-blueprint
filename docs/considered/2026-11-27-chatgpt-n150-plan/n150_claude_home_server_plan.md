# N150 Home Server: Containerization, Claude Code, and Secure Development Plan

**Status:** Proposed architecture and implementation plan\
**Prepared:** 25 November 2026\
**Scope:** Run Claude Code and application development on the existing
TRIGKEY Intel N150 mini PC, while continuing to host personal production
applications on that same machine.

------------------------------------------------------------------------

## 1. Executive recommendation

Use the existing N150 as the starting point. Do not buy another mini PC
yet.

The intended arrangement is:

-   The N150 remains the always-on home server.
-   Claude Code runs on the N150 under a dedicated, restricted Linux
    account.
-   Development happens on the N150, because that is where Claude and
    the repositories will live.
-   Production applications continue to run on the N150, but are
    separated from development.
-   Docker Compose is the proposed standard for packaging and operating
    applications, introduced incrementally rather than through a
    big-bang migration.
-   Development and production use separate application instances,
    databases, credentials, volumes, and configuration.
-   Staging is created when useful for release checks; it does not need
    to run continuously.
-   Access remains private through Tailscale Serve. Do not expose
    agent-control or administration interfaces to the public internet.
-   Backups remain independent of Claude and are copied to the main PC.
    Test restoration, not just backup creation.

This is a practical starting architecture, not a promise that the N150
can run every workload indefinitely. Its 16 GB of RAM and low-power
four-core CPU are likely to be adequate for a few lightweight apps and a
modest number of agent sessions. Concurrent builds, tests, database
activity, and several active agents are the workloads most likely to
expose limits.

**Core principle:** Development and production may share one physical
machine, but must not share trust, data, credentials, or uncontrolled
write access.

------------------------------------------------------------------------

## 2. Current assumptions and known facts

The plan is based on the following information. Verify it during the
initial audit rather than treating every item as a confirmed
configuration detail.

### Known setup

-   Hardware: TRIGKEY mini PC with Intel N150.
-   Memory: 16 GB RAM.
-   OS: Ubuntu Server.
-   Hostname / SSH alias: `minipc`; `ssh minipc` works.
-   Remote access: Tailscale Serve, intended for private tailnet access.
-   Existing applications are installed and running directly on Ubuntu
    rather than in containers.
-   There are currently two personal applications:
    -   A collection manager, actively used.
    -   A financial-advisor-style/data application, early-stage and
        mostly collecting data daily.
-   At least two more services may be added later, but they are not
    immediate priorities.
-   The applications are single-user and generally idle.
-   Daily backups are copied to the main PC.
-   The main PC is substantially more powerful (Ryzen 9 5900, 32 GB RAM,
    RTX 3080), but the intended always-on development host is the N150.
-   Desired Claude workload: approximately 3--5 concurrent
    sessions/agents eventually.

### Assumptions to verify

-   Exact Ubuntu release, kernel, Docker/Compose availability, disk
    layout, free disk space, and current resource usage.
-   Application stacks (for example Rails, Node/React, Python),
    versions, build requirements, and system packages.
-   Which databases are used (PostgreSQL, SQLite, another database),
    where their data lives, and how they are backed up.
-   How each application starts today: systemd service, process manager,
    cron, user session, or another mechanism.
-   Which jobs run on a schedule and whether more than one application
    instance could accidentally run the same job.
-   Which ports listen on the host and which services are reachable from
    the LAN or tailnet.
-   Whether any application currently needs privileged access, host
    filesystem access, USB devices, or other special capabilities.
-   Whether Tailscale Serve routes to a reverse proxy or directly to
    individual applications.
-   Whether the financial/data application holds API keys, brokerage
    credentials, or other high-impact secrets. Treat any such
    credentials as sensitive and keep them out of development by
    default.

Do not start moving services until this inventory is complete.

------------------------------------------------------------------------

## 3. Proposed high-level architecture

One physical host, with distinct operational boundaries.

``` text
                         Private tailnet
                               |
                         Tailscale Serve
                               |
                     Private reverse proxy
                       /       |        \
                      /        |         \
              Production   Dev UI /    Admin UI
              applications  tools      (restricted)
                   |           |
             Production     Development
              Compose        Compose
              project        project
                   |           |
             Prod DBs /     Dev DBs /
             volumes        test data
                   |           |
              Production     Git repos /
              secrets        worktrees
                               |
                        Claude Code agents
                        (dedicated Linux user)
                               |
                    Restricted build/deploy path
                               |
                  No unrestricted Docker socket
```

The diagram is conceptual. The exact routing and proxy arrangement
should be decided after auditing current Tailscale Serve and application
listeners.

### Separation model

  -----------------------------------------------------------------------
  Area                    Purpose                 Trust level / access
  ----------------------- ----------------------- -----------------------
  Host OS                 Networking, storage,    Admin-only
                          service management,     
                          updates                 

  Production Compose      Serve real application  Production credentials
  projects                users and scheduled     and persistent data
                          jobs                    

  Development Compose     Feature work, local     Test data and
  projects                testing, experiments    development-only
                                                  credentials

  Claude execution        Edit code, run approved Restricted; no
  account                 tests and development   production secrets
                          commands                

  Control interface       Submit tasks, inspect   Private and
                          status, approve         authenticated; no
                          specific operations     arbitrary shell
                                                  endpoint

  Backup destination      Independent recovery    Not writable by Claude
                          copy                    
  -----------------------------------------------------------------------

Containers improve repeatability and help organize processes.
**Containers are not equivalent to virtual machines and are not, by
themselves, a complete security boundary.** They share the host kernel.

------------------------------------------------------------------------

## 4. Why containerize?

Docker Compose is a good fit for this scale because it provides a
repeatable description of how an application and its dependencies run.

### Benefits

-   **Reproducibility:** the runtime, dependencies, startup command, and
    service relationships are described in version-controlled files.
-   **Portability:** moving an application to another Linux host is
    generally easier when its deployment is described in Compose and its
    data is handled separately.
-   **Environment separation:** development and production can use
    separate Compose projects, databases, volumes, networks, and
    configuration.
-   **Operational consistency:** future applications can follow a common
    pattern.
-   **Safer experiments:** development dependencies and processes can be
    stopped or recreated without casually changing production services.
-   **Simpler rollback:** a known application image/version can be
    redeployed, provided database migrations and data compatibility are
    handled correctly.

### Costs and limitations

-   Docker adds another layer to understand and maintain.
-   Images consume disk space and need rebuilding and security updates.
-   Persistent volumes and database backups require deliberate
    management.
-   Networking and permissions can become confusing.
-   A container with excessive mounts or privileges can still damage the
    host.
-   A rootful Docker daemon is highly privileged. Membership in the
    `docker` group is effectively administrative access.
-   A container does not automatically prevent access to the LAN, host
    services, or other reachable systems.

For a very simple service, a systemd-managed process on the host can
still be a legitimate choice. The recommendation to standardize on
Compose is based on the expected growth in app count and the desire for
repeatable deployments---not because every app inherently needs Docker.

### Recommended approach

-   Use Docker Compose, not Kubernetes.
-   Keep each application's Compose definition in its repository or a
    clearly managed deployment repository.
-   Start with one existing application and prove the process.
-   Do not rewrite application code merely to containerize it.
-   New applications should preferably use the same deployment
    convention from their beginning, where their stack supports it.

------------------------------------------------------------------------

## 5. Development, staging, and production

### Development (DEV)

Development runs on the N150, alongside Claude Code.

It should have:

-   Its own application instance.
-   Its own database or isolated SQLite data file.
-   Synthetic or disposable test data by default.
-   Development-only environment variables and credentials.
-   A separate Compose project and separate volumes.
-   No automatic access to production secrets or production database
    files.
-   No production scheduled jobs, email sending, payments, or other side
    effects unless explicitly mocked or safely disabled.

Claude should normally work only in development repositories and
worktrees. Production deployment should be a distinct, controlled
operation.

### Production (PRD)

Production continues serving the real application.

It should have:

-   Persistent production volumes.
-   Production-only secrets and configuration.
-   Separate database roles and credentials.
-   Explicitly controlled scheduled jobs.
-   Health checks and logs.
-   Independent backups and a tested restore procedure.
-   A documented update and rollback process.

Do not let a development instance connect to the production database
simply because it is convenient.

### Staging (STG)

Staging is useful when it catches problems that development tests do
not---for example, production-like configuration, a migration rehearsal,
or an end-to-end release check.

It does **not** need to run all the time.

For this setup, staging can be:

-   Started temporarily for a release check.
-   Hosted in a separate Compose project.
-   Populated with synthetic or sanitized data.
-   Configured with staging-only secrets and external integrations
    disabled or mocked.
-   Removed or stopped after validation.

Do not create three permanently running copies of every app on a 16 GB
machine unless a real workflow justifies the cost.

### A practical environment layout

``` text
/srv/apps/
  collection-manager/
    compose.prod.yaml
    compose.dev.yaml
    .env.prod              # not committed
    .env.dev               # not committed
  financial-app/
    compose.prod.yaml
    compose.dev.yaml
    .env.prod              # not committed
    .env.dev               # not committed

/home/claude-agent/
  work/
    collection-manager/
    financial-app/
```

This is an example, not a mandated path layout. Choose paths after
inspecting existing application locations and backup scripts. Avoid
moving data or changing paths in a way that silently breaks the current
backup routine.

Compose project names and volume names must be distinct between
environments. For example, `collection-prod` and `collection-dev`, not
two stacks that accidentally reuse the same named volume.

------------------------------------------------------------------------

## 6. Claude Code on the N150

### Why this is feasible

Claude Code performs much of its model inference remotely. The N150
performs local work such as:

-   Running Claude Code and its subprocesses.
-   Reading and editing files.
-   Running Git and managing worktrees.
-   Executing tests, builds, linters, and scripts.
-   Running development containers and local services.

Therefore, Claude Code sessions that are mostly waiting for remote
responses may use relatively modest local resources. Local builds, test
suites, bundlers, and database workloads are more demanding.

### Dedicated operating-system identity

Create a dedicated unprivileged Linux account for agent execution, such
as `claude-agent`.

It should:

-   Own only its own workspace and temporary files.
-   Not be a member of `sudo` or `docker`.
-   Not have access to production secrets, database directories, backup
    directories, or unrelated home directories.
-   Not be able to modify host service definitions, firewall rules,
    Tailscale configuration, or system-wide packages.
-   Use separate credentials from the human administrator.
-   Have only the network access needed for the development workflow.

A separate account for a controller/UI service is also sensible if a
custom interface is eventually built.

### Sandbox and filesystem access

Use Claude Code's supported sandboxing features where available on the
installed Linux distribution, and verify that they actually work in the
installed version.

On Linux, Claude Code sandboxing may rely on tools such as Bubblewrap.
Do not assume that merely enabling a setting provides a complete
security boundary. Test what the agent can read, write, execute, and
reach over the network.

The intended policy:

-   Read/write access to explicitly designated development workspaces.
-   Read-only access to narrowly selected shared documentation, if
    needed.
-   No production data directories.
-   No backup destination.
-   No SSH private keys or broad host credentials.
-   No host Docker socket.
-   No privileged container execution.
-   No unrestricted `sudo`.
-   Network access restricted to what is needed, to the extent
    practical.

If the native sandbox cannot enforce the required boundaries reliably,
consider a stronger isolation approach such as a dedicated VM or a
separate machine. A container can help package the agent environment,
but a container sharing the same kernel is not equivalent to a VM.

### Agent permissions and approvals

-   Avoid `--dangerously-skip-permissions` for this always-on
    environment.
-   Use explicit permission rules and approvals for consequential
    operations.
-   Require human approval for production deployment, destructive
    database changes, credential changes, firewall/Tailscale changes,
    and changes to backup or recovery systems.
-   Treat commands suggested by repository files, issue descriptions,
    webpages, package scripts, and agent output as untrusted until
    reviewed.
-   Keep agent roles narrow. A code-writing agent should not
    automatically have the authority to deploy or administer the host.

### Multiple agents and Git

Use separate Git worktrees or separate working directories for agents
working on the same repository. Avoid having multiple agents modify the
same checkout concurrently.

A useful division of responsibilities could be:

-   Builder: implement a scoped feature.
-   Reviewer: inspect the diff and tests without editing the same
    worktree.
-   Test/debug agent: reproduce and diagnose failures.
-   Planner: inspect requirements and propose a task breakdown.

More agents do not automatically mean faster progress. Coordination,
merge conflicts, duplicated work, and local test contention can outweigh
the benefit.

------------------------------------------------------------------------

## 7. The most important security boundaries

### 7.1 Do not give Claude the Docker socket

This is a major design constraint.

Access to a rootful Docker daemon is effectively host-administrator
access in many configurations. Mounting `/var/run/docker.sock` into an
agent container or adding the agent account to the `docker` group would
undermine the intended isolation.

If Claude needs to build or deploy containers, use a deliberately
constrained mechanism. Options to evaluate later include:

-   A separate deployment service with a narrow allowlist of actions.
-   A controlled CI/build process.
-   A rootless build tool or isolated builder.
-   A human-operated deployment command.

Do not solve the convenience problem by handing the agent unrestricted
Docker control.

### 7.2 Production data and credentials

-   Keep production secrets outside Git.
-   Keep them out of Claude's environment and workspace.
-   Use separate credentials for each application and environment.
-   Use separate database users and databases for development and
    production.
-   Do not copy production data into development without a deliberate
    sanitization and access decision.
-   Avoid passing secrets in command-line arguments, logs, screenshots,
    or task prompts.
-   Rotate credentials if they are accidentally exposed.

For a financial application, API keys or financial-service credentials
deserve especially careful treatment. If they are required by a
production data-collection process, the development instance should not
inherit them by default.

### 7.3 Container hardening

For application containers, where compatible:

-   Run as a non-root user.
-   Avoid `privileged: true`.
-   Drop unnecessary Linux capabilities.
-   Avoid host networking.
-   Avoid mounting the host root filesystem or broad home directories.
-   Prefer read-only root filesystems where practical.
-   Mount only required persistent data directories.
-   Pin image versions; consider image digests for critical base images.
-   Keep base images and application dependencies updated.
-   Use health checks.
-   Set reasonable CPU and memory limits/reservations where supported
    and useful.
-   Do not expose database ports publicly or to the LAN unless genuinely
    required.

A Docker bridge network is not a complete network-security policy.
Containers may still be able to reach host services or other LAN systems
depending on routing and firewall configuration. Verify the actual
network behavior.

### 7.4 Tailscale and remote control

Tailscale Serve is intended to provide private tailnet access, which is
preferable to exposing administration interfaces publicly.

Still:

-   Verify that the Serve configuration is private and does not
    unintentionally publish a service.
-   Use Tailscale access controls/grants as appropriate.
-   Keep Portainer and any agent dashboard restricted to trusted
    users/devices.
-   Use application authentication as well as network-level access
    control for sensitive control interfaces.
-   Do not expose a general-purpose shell or arbitrary command execution
    endpoint through a web UI.
-   Avoid public webhook endpoints unless there is a specific, secured
    requirement.

### 7.5 Prompt injection and untrusted repositories

Claude may inspect source code, README files, issues, webpages, package
metadata, and other untrusted content. Such content can contain
instructions designed to manipulate an agent.

Mitigations:

-   Treat repository content and external text as data, not authority.
-   Do not give an agent access to secrets it does not need.
-   Restrict filesystem and network access.
-   Review dependency changes and install scripts.
-   Use lockfiles and pinned dependencies.
-   Be cautious with unfamiliar GitHub repositories, binary releases,
    and packages.
-   Review diffs before merging or deploying.
-   Do not let an agent automatically execute arbitrary commands copied
    from untrusted instructions.

No automated code review can prove that a repository or binary is clean.
Static analysis and agent review reduce risk but do not provide a
guarantee.

------------------------------------------------------------------------

## 8. Control interface and notifications: later phase

A custom interface to submit tasks, inspect sessions, chat with Claude,
manage agents, and receive notifications could be useful, but it should
not be the first milestone.

If built, separate the control plane from the execution environment.

### Suggested design principles

-   Private access through Tailscale.
-   Authentication and authorization.
-   A queue of predefined task types rather than arbitrary shell
    commands.
-   Explicit approval for high-impact actions.
-   Audit log of task submissions, approvals, agent actions, and
    deployments.
-   Clear separation between viewing session status and authorizing
    execution.
-   Rate limits and resource limits.
-   Safe handling of secrets and logs.
-   No direct access to the Docker socket.
-   A kill/stop mechanism for active jobs.

Do not build a dashboard that simply accepts any text and runs it as a
shell command under a powerful account.

Start with existing Claude Code interaction methods and only build a
custom UI once the underlying execution and permission model is stable.

------------------------------------------------------------------------

## 9. Performance and capacity planning

### Hardware reality

The N150 is a low-power four-core CPU with 16 GB RAM. It is a reasonable
starting host for a few lightweight personal services, but it is not a
high-throughput build server.

The number of installed apps is not the most useful predictor of
performance. The relevant factors are:

-   How much memory each service holds.
-   Whether the apps run continuously or are mostly idle.
-   Database size and query patterns.
-   Scheduled jobs and data collection.
-   Number of agents actively running commands.
-   Build/test parallelism.
-   Docker image builds and disk I/O.
-   Whether services perform CPU-intensive processing locally.

### Initial operating policy

Start conservatively:

-   Allow several Claude sessions to exist, but initially limit
    simultaneous heavy execution to one or two agents.
-   Avoid running several full test suites or image builds at once.
-   Set per-service resource limits after observing real usage.
-   Keep development databases small and disposable.
-   Stop unused development and staging services.
-   Monitor disk usage, Docker image growth, and log growth.
-   Avoid running unnecessary background services.

Three to five agent sessions may be practical if most are waiting on
remote model responses. Three to five agents simultaneously building,
testing, and running data jobs may not be.

### What to monitor

-   Memory used, available memory, and swap activity.
-   CPU load and sustained utilization.
-   OOM-killer events and container restarts.
-   Disk free space and inode usage.
-   Disk I/O wait and database latency.
-   Application response times during agent workloads.
-   Build and test duration.
-   Container image and volume growth.
-   Backup duration and success.

Useful tools can include `htop`, `free`, `vmstat`, `df`, `iostat` (if
installed), `docker stats`, `journalctl`, and the system's OOM logs.
Choose a small set rather than installing a large monitoring stack
immediately.

### Upgrade triggers

Consider a separate development machine or a RAM upgrade only when
measurements show recurring problems, such as:

-   Memory pressure and swap thrashing during normal work.
-   Production apps becoming unresponsive while agents build or test.
-   Persistent CPU saturation that materially slows development.
-   Disk I/O contention affecting databases.
-   The desired 3--5 active agents regularly competing for resources.
-   A need for stronger isolation than a shared host can reasonably
    provide.

The first bottleneck may be memory, CPU, or disk I/O; measure before
buying hardware.

------------------------------------------------------------------------

## 10. Backups, recovery, and rollback

Backups are a separate security and reliability boundary. They should
not depend on Claude behaving correctly.

### Existing backup arrangement

The current manual copy command is:

``` bash
rsync -av minipc:.local/share/saku/backups/ ~/backups/saku/
```

This is an existing Saku backup path. Do not repurpose or rename it as
part of the application migration without understanding its use.
Preserve existing backup expectations.

### Recommended backup principles

-   Continue copying backups to the main PC or another independent
    destination.
-   Ensure the Claude account cannot modify or delete the backup
    destination.
-   Keep multiple historical versions rather than only the latest copy.
-   Back up application data and configuration needed for restoration.
-   Keep secrets backed up securely, separately from ordinary source
    code.
-   For PostgreSQL, use database-aware backups such as
    `pg_dump`/`pg_dumpall` or a properly designed backup system. Do not
    assume that copying a live database data directory is a valid
    consistent backup.
-   For SQLite, use a safe backup method or SQLite's backup facilities
    rather than blindly copying a database while it is being written.
-   Include uploaded files and other persistent application data.
-   Test restoration to a separate location.
-   Document how to recover if the N150 disk fails or a migration
    corrupts data.

### Before each migration

1.  Create a verified backup.
2.  Record the current service configuration and data locations.
3.  Test a restore if the data is important and the procedure is not
    already proven.
4.  Prepare the new containerized instance separately.
5.  Validate the new instance without allowing it to write to production
    data.
6.  Schedule a controlled cutover.
7.  Keep the old installation and its data intact until the new instance
    is confirmed healthy.
8.  Have a rollback plan that does not require guessing.

Do not run two production instances against the same database or run
duplicate scheduled jobs during a migration.

------------------------------------------------------------------------

## 11. Deployment and application lifecycle

A simple release flow:

``` text
Claude edits code in DEV
        |
        v
Tests / lint / review
        |
        v
Human reviews changes
        |
        v
Build a versioned image
        |
        v
Deploy to temporary STG (when useful)
        |
        v
Validate behavior and migrations
        |
        v
Human approves production deployment
        |
        v
Back up / confirm recovery point
        |
        v
Deploy PRD
        |
        v
Health check and observe
        |
        +---- failure ---> rollback / restore plan
```

### Important deployment details

-   Use versioned image tags rather than relying on `latest`.
-   Keep Compose files and deployment configuration under version
    control.
-   Keep secrets outside the repository.
-   Record which image version is running in production.
-   Use health checks and verify service readiness.
-   Treat database migrations as a separate risk from application image
    rollback. An old application image may not work with a newer schema.
-   Prefer backward-compatible migrations where possible.
-   Define what "rollback" means for each app: image rollback, config
    rollback, database restore, or a combination.
-   Avoid automatic production deployment from an agent's successful
    test run.

A private registry is not required at the beginning. Depending on the
workflow, images can be built on the N150 or built elsewhere and
transferred. Building locally is simpler initially, but image builds add
CPU and I/O load. This can be revisited if it becomes a bottleneck.

------------------------------------------------------------------------

## 12. Migration strategy: one app at a time

Do not containerize both existing applications simultaneously.

### Phase 0 --- Read-only audit

Collect:

-   OS and kernel versions.
-   CPU, memory, disk layout, and free space.
-   Running services and processes.
-   Listening ports.
-   Tailscale Serve configuration.
-   Application directories and startup methods.
-   Database types, data paths, and backup methods.
-   Scheduled jobs and external integrations.

Do not install Docker, create accounts, change firewall rules, or move
application data during this phase.

### Phase 1 --- Establish the host baseline

-   Apply appropriate OS security updates.
-   Review SSH and administrator access.
-   Confirm Tailscale Serve is private.
-   Confirm backups and restore procedure.
-   Decide on storage locations and ownership.
-   Install and configure Docker Engine and Compose only after reviewing
    the current host state.
-   Keep Docker administration restricted to the human administrator.

### Phase 2 --- Build a reusable application template

Create a standard pattern for:

-   Dockerfile.
-   Compose configuration.
-   Non-root runtime user.
-   Environment-specific configuration.
-   Persistent data.
-   Health checks.
-   Logging.
-   Resource controls.
-   Backup and restore.
-   Deployment and rollback notes.

The exact Dockerfile depends on each app's language and framework. Do
not assume all apps use the same runtime.

### Phase 3 --- Migrate the lower-risk application first

Choose the app that is easiest to restore and least disruptive if
migration takes longer.

-   Build the development container first.
-   Validate it with test data.
-   Build the production container configuration.
-   Back up the existing production app.
-   Test the new production container on a temporary port with separate
    data.
-   Validate all important workflows.
-   Plan a short cutover.
-   Keep the old service available for rollback until the new service is
    proven.

### Phase 4 --- Migrate the second application

Repeat the proven pattern, adjusting the template only when there is a
real reason.

### Phase 5 --- Set up Claude Code

-   Create the dedicated account.
-   Set up a restricted workspace.
-   Verify sandbox behavior.
-   Set permission rules.
-   Confirm the agent cannot read production secrets or backups.
-   Confirm the agent cannot access the Docker socket or administer the
    host.
-   Start with one agent and a small task.
-   Add concurrency gradually while monitoring resource usage.

It may be simpler to establish the dedicated Claude account and test its
isolation before the application migration, but avoid giving it access
to any production resources during the transition.

### Phase 6 --- Optional control interface

Only after the basic agent workflow is stable, evaluate a dashboard,
queue, notifications, and approval workflow.

------------------------------------------------------------------------

## 13. Database and storage choices

The correct layout depends on the applications.

### PostgreSQL

Possible approaches:

1.  One PostgreSQL service per application/environment.
    -   Stronger operational separation.
    -   More memory and maintenance overhead.
2.  One shared PostgreSQL server with separate databases and users.
    -   Lower overhead.
    -   Shared failure domain and more care required with permissions.

For a small N150, a shared PostgreSQL service may be reasonable if each
app has its own database, role, and credentials, and the network
permissions are deliberate. If stronger isolation is more important than
resource efficiency, separate database services may be preferable.

Do not decide this before inventorying the existing apps and their
database requirements.

### SQLite

SQLite may be perfectly appropriate for a small single-user app. It does
not need a separate database server. Ensure its database file is stored
in a persistent volume with correct permissions and a safe backup
procedure.

### Persistent data

-   Keep persistent data outside the disposable container filesystem.
-   Use named volumes or carefully managed bind mounts.
-   Document exactly where each database, upload directory, and other
    durable data lives.
-   Avoid ambiguous volume reuse across dev and prod.
-   Do not delete volumes as part of routine container cleanup unless
    their contents are known and backed up.

------------------------------------------------------------------------

## 14. Additional risks and decisions worth considering

### Single-host failure

Development and production on one N150 means one hardware or OS failure
can affect both. Independent backups reduce data-loss risk but do not
provide availability. Decide whether downtime is acceptable for these
personal applications.

### Resource contention

A heavy build or test can affect production responsiveness. Resource
limits and concurrency policies help, but they cannot create CPU or RAM
that the machine does not have.

### Shared kernel

Containers share the host kernel. A kernel vulnerability or container
escape can affect the host. Keep the OS patched, minimize privileges,
and consider a VM or separate machine if the threat model requires a
stronger boundary.

### Host compromise

If an attacker gains administrator access to Ubuntu, both development
and production may be compromised. Tailscale reduces exposure but does
not make the host invulnerable. Keep administrator credentials secure,
patch the host, and minimize exposed services.

### Secrets leakage through logs and agent context

Agents may print environment variables, include secrets in test output,
or write sensitive values into generated files. Keep secrets out of the
agent's environment and inspect logs before sharing them.

### Scheduled jobs and duplicate execution

Applications that collect data daily may have cron jobs, timers, or
background workers. During migration, ensure only the intended
production instance runs those jobs. Development and staging must
disable them or use harmless test equivalents.

### External side effects

Emails, webhooks, financial API calls, payments, and other external
actions should be disabled or mocked in development. A test environment
must not accidentally behave like production.

### Updates and supply chain

Containers do not remove the need to patch Ubuntu, Docker, base images,
language dependencies, and application libraries. Use trusted sources,
lockfiles, pinned versions, and a deliberate update process.

### Disk capacity

Images, build caches, logs, databases, and backups can accumulate.
Establish retention and cleanup policies. Never run broad Docker prune
commands without understanding whether they can remove needed images or
volumes.

### Privacy and data handling

If the apps collect personal, financial, or other sensitive data, decide
what data may be sent to external model providers through prompts, logs,
or code context. Do not put production records or credentials into
Claude prompts unnecessarily.

### Recovery objectives

Decide how much data loss is tolerable (recovery point objective) and
how long restoration may take (recovery time objective). Daily backups
may be sufficient for low-change personal data, but daily-only backups
could lose a day of important changes. The answer depends on the actual
data and how often it changes.

------------------------------------------------------------------------

## 15. What not to do

-   Do not buy another mini PC before measuring actual resource
    pressure.
-   Do not migrate every app in one operation.
-   Do not introduce Kubernetes.
-   Do not keep permanent staging instances without a reason.
-   Do not give Claude unrestricted `sudo`.
-   Do not give Claude Docker socket access or membership in the
    `docker` group.
-   Do not mount production secrets or backup directories into the agent
    workspace.
-   Do not let development point at production databases.
-   Do not expose an arbitrary shell endpoint through a dashboard.
-   Do not assume Tailscale alone replaces application authentication.
-   Do not assume containers are equivalent to VMs.
-   Do not assume a successful backup command means the data can be
    restored.
-   Do not run two production instances or duplicate scheduled jobs
    against the same data during cutover.
-   Do not let a cleanup command delete persistent volumes without
    verifying their contents.

------------------------------------------------------------------------

## 16. Open questions to resolve during the audit

1.  What exact frameworks and runtime versions do the two existing
    applications use?
2.  Which database does each application use, and where is its data
    stored?
3.  How are the applications currently started and supervised?
4.  What scheduled jobs, workers, and external integrations do they use?
5.  What are the N150's disk capacity, free space, and storage layout?
6.  What is the current Tailscale Serve routing arrangement?
7.  Does either app store financial credentials, API tokens, or other
    sensitive data?
8.  What restore process currently exists for each app, and has it been
    tested?
9.  Which app is the safer first migration candidate?
10. What exact tasks should Claude be allowed to perform without
    approval, and which must require a human?
11. Is a temporary staging environment actually useful for these apps?
12. Should PostgreSQL be shared across small apps or isolated per app?

------------------------------------------------------------------------

## 17. First actions

The next step is **not** to install more software. It is to establish
the current state without changing it.

Run a read-only audit and retain the output. Useful initial commands
include:

``` bash
hostnamectl
uname -a
lscpu
free -h
lsblk -o NAME,SIZE,FSTYPE,MOUNTPOINTS
df -hT
getent passwd
id
systemctl --type=service --state=running
sudo ss -lntup
tailscale serve status
```

These commands are an initial snapshot, not a complete security audit.
Some output may contain usernames, paths, IP addresses, or service
details; review and redact anything you do not want to share.

Then inspect each application's:

-   Repository and runtime configuration.
-   Current systemd/process-manager configuration.
-   Database type and data location.
-   Scheduled jobs.
-   Environment variables and secret locations (do not paste secret
    values).
-   Existing backup and restore procedure.

After that, design the first application's Compose setup around its
actual stack and data layout.

------------------------------------------------------------------------

## 18. Final recommendation

Proceed with the N150. The hardware is sufficient to establish the
architecture and begin running Claude Code and development alongside a
small number of personal production applications.

Adopt Compose as the common deployment standard, but migrate
incrementally. Keep development and production operationally separate.
Keep Claude unprivileged and away from production data, secrets,
backups, and the Docker socket. Keep staging temporary. Monitor real
workloads before considering a hardware upgrade.

The most important work is not writing Dockerfiles. It is getting the
boundaries, data persistence, backups, permissions, and
deployment/rollback process right.

**First milestone:** audit the current host and both applications, then
containerize one application end-to-end---including a tested restore and
rollback---before repeating the process.
