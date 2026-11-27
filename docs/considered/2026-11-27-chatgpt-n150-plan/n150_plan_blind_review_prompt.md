# Blind review prompt: N150 + Claude Code home-server plan

You are reviewing the attached Markdown architecture plan as an
independent technical reviewer.

## Blind-review rule

Treat the document as the only source of project-specific facts. Do not
assume you know the author's prior conversations or intentions. Do not
simply endorse the proposed design. Identify incorrect assumptions,
missing requirements, hidden complexity, security weaknesses,
operational risks, and simpler or stronger alternatives.

## Review objectives

1.  **Consistency**
    -   Are the architecture, phases, security boundaries, and
        deployment workflow internally consistent?
    -   Are any recommendations contradictory or underspecified?
    -   Does the plan clearly distinguish what is known from what must
        be audited?
2.  **Hardware feasibility**
    -   Is an Intel N150 with 16 GB RAM a reasonable host for the
        described workloads?
    -   Which workloads are likely to be bottlenecks?
    -   Are the suggested concurrency expectations appropriately
        cautious?
    -   What measurements should determine whether to move development
        elsewhere?
3.  **Security**
    -   Assess the proposed Linux-user separation, Claude sandboxing,
        Docker/Compose isolation, Tailscale Serve, secrets handling,
        production-data separation, and backup protection.
    -   Identify any statements that overstate the protection provided
        by containers or sandboxing.
    -   Explain realistic attack paths, especially prompt injection,
        malicious repositories/dependencies, Docker daemon access, host
        networking, and compromised credentials.
    -   Recommend practical controls suitable for a single-user home
        server, not an enterprise wish list.
4.  **Containerization and deployment**
    -   Is Docker Compose the right default?
    -   Are there cases where systemd-managed host processes, Podman,
        rootless containers, or VMs would be better?
    -   Evaluate shared versus per-app PostgreSQL services, SQLite
        persistence, volume management, image pinning, migrations,
        rollback, and backups.
    -   Identify any migration steps that are missing or unsafe.
5.  **Development / staging / production**
    -   Is it sensible to run development and production on one physical
        machine?
    -   Is temporary staging sufficient?
    -   What safeguards are necessary to prevent development jobs,
        scheduled tasks, or external side effects from affecting
        production?
6.  **Operational completeness**
    -   What important topics are missing (monitoring, updates, log
        retention, disk capacity, restore drills, disaster recovery,
        secrets rotation, access control, etc.)?
    -   Which steps should be reordered?
    -   What should be deferred to avoid overengineering?
7.  **Alternative architectures**
    -   Present up to three materially different approaches, including
        their trade-offs.
    -   State whether you would keep the N150 as the combined dev/prod
        host, separate dev and prod, or use a VM/other boundary.
    -   Recommend one approach for the stated scale and explain why.

## Required output

Return a concise but substantive review with these sections:

-   **Overall verdict:** sound / sound with changes / not recommended.
-   **Critical issues:** anything that should be fixed before
    implementation.
-   **Important improvements:** worthwhile changes that are not
    blockers.
-   **Potential overengineering:** what can be simplified or deferred.
-   **Alternative architecture(s):** pros, cons, and when each makes
    sense.
-   **Revised implementation order:** practical sequence of milestones.
-   **Questions that must be answered by the host audit:** only
    questions that materially affect the design.
-   **Specific edits:** quote the heading or topic and state exactly
    what should change.

Be candid. Prioritize actionable findings over generic best practices.
Distinguish a genuine vulnerability from a theoretical concern, and
distinguish a hard requirement from a preference. Do not rewrite the
entire plan unless necessary.
