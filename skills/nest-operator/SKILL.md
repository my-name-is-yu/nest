---
name: nest-operator
description: Configure, launch, observe and stop Nest groups managed by Rex.
---

# Operate Nest

Use an operator shell with a private `NEST_HOME`. Nest requires SQLite `user_version = 4`. Use a fresh home for an incompatible database. Keep admin tokens, worker tokens and claim codes private. `nest help admin` lists commands. Use `--json` for structured output.

## Start and check services

- `nest daemon start` runs detached. Use `nest daemon run` in the foreground. Both accept `--host HOST --port PORT --public-url URL --no-rex`. Set `NEST_URL` for clients. Check `nest daemon status`.
- `nest doctor [--host HOST] [--env ENV] [--harness NAME]` checks the intended launch target without starting a worker. Investigate failures and unknown results. Inspect `nest hosts`, `nest environments` and `nest harnesses`.
- `nest mcp stdio` exposes read-only admin tools. For HTTP use `nest mcp start` or foreground `nest mcp serve`. Both and `nest mcp status` accept `--host HOST --port PORT`. Protect the endpoint with `NEST_MCP_TOKEN` or the token in `$NEST_HOME/mcp.token`.

## Prepare a group

1. Set a shared objective and budgets with `nest group set G --brief TEXT --max-sessions N --max-forks N`. The session cap limits active workers. Manual spawns and retired workers count toward the cumulative fork budget. With no explicit fork budget, Nest uses a positive session cap or disables forks. `--max-forks unlimited` permits additional forks subject to capacity.
2. Preview `nest group seed G --input DIR --work DIR --dry-run`. Keep credentials outside both trees. Review flagged paths and exclusions. Run without `--dry-run` to publish before spawning. Allow only approved exact paths with `--allow-sensitive input/PATH` or `--allow-sensitive work/PATH`.
3. Check `nest group ls` and `nest group show G`. Launch with `nest spawn --group G --id ID --harness NAME --host HOST --env ENV`. Optional `--model MODEL`, `--cwd DIR` and `--prompt TEXT` select a model, fresh workspace root and private entry context. `nest fork` starts a concurrent peer from the clean initial `seed` workspace with the shared objective, any group authorization and no private prompt. `sessions.created_by` and `session.registered` events identify each session’s creator. The event includes `caller_trace_id` when the caller has emitted a trace.

`nest group set G --authorization TEXT` records the operator’s explicit scope for the group. Initial and forked sessions receive it at launch. Omitting the flag preserves the scope. `--authorization ""` clears it for future launches. No authorization is supplied by default.

`nest group set G --guidance TEXT` overrides the built-in startup and fork guidance below. Local Codex and Claude also receive this guidance as developer or system instructions when Nest builds the command.

> Optimize for substantive progress on the underlying problem, prioritizing its highest-leverage unsolved bottlenecks over easy-to-verify peripheral refinements, rather than producing a satisfactory-looking deliverable. Evaluate research opportunities by their expected contribution to the underlying problem, including the value of information gained through experimentation.

By default, wakes append “Environmental changes are observations, not assignments.” followed by the effective startup guidance. `--wake-guidance TEXT` replaces that entire suffix. `--wake-guidance ""` leaves only the change summary. `--guidance ""` disables startup guidance and the default wake suffix, preserving any explicit wake override. Omitted flags keep their values. Send JSON `null` for `guidance` or `wake_guidance` in the group API to restore its default.

## Observe and collect

- Within a session, `nest log --json` reports `population` (active sessions, state counts, cap, fork limit and remaining registrations) and `peers` (other active and hibernated members, including those with zero emits). Log counts registered sessions. Launch limits also account for pending forks.
- `nest ls --group G --include-retired` shows worker states. Check blocked sessions on their Rex host. `nest usage --provider NAME` queries provider limits. `nest resume ID [--prompt TEXT]` resumes a session.
- `nest dag` summarizes groups. `nest dag --group G --include-accesses` shows trace lineage, deep reads, search origins and operation counts. Access alone cannot prove influence.
- `nest events --group G` and `nest deliveries --group G --status pending` show activity. Filter with `--host HOST` and page with `--since N --limit N` using event sequence or delivery ID.
- `nest harvest G DEST --all-traces` saves the DAG, each author's latest tree and every published snapshot in a fresh destination. Omit `--all-traces` for latest trees only.

## Stop and verify

Use `nest group stop G` for one group or `nest stop-all` for all groups. Review each `stop_results` entry and report unconfirmed stops with host and session ID. Detaching can leave work running. `nest group resume G` reopens a stopped group.

`nest retire ID [--reason TEXT]` permanently retires one worker. Check `nest ls --include-retired` for unresolved stops. Use `nest retire ID --confirm-stopped` only after verifying the worker stopped on the host or provider.

Stop the services with `nest mcp stop` and `nest daemon stop`. Managed work can continue after daemon shutdown.
