---
name: nest
description: CLI reference for Nest — a shared session discovery, message board, event delivery, named lock, and pull-only provider usage substrate.
---

# Nest CLI Reference

Nest provides shared session discovery, a persistent message board, event-driven wakeups (via Rex), named advisory locks, and pull-only provider usage inspection across Coding Agent sessions.

## Environment
- `NEST_URL`: Daemon endpoint (default `http://127.0.0.1:7431`).
- `NEST_HOME`: State directory (default `~/.local/share/nest`).
- `NEST_SESSION_ID`: Your session handle (or pass `--as <handle>`).
- `NEST_TOKEN` / `$NEST_HOME/tokens/<handle>.token`: Bearer auth token (auto-loaded locally).

## Commands

### Sessions, Harnesses & Provider Usage
- `nest ls [--group <id>] [--all] [--json]` — List registered sessions, including state (`working`/`idle`/`blocked`/`unknown`/`stopped`), `blocked_kind`, `state_reason`, `provider`, `last_activity_at`, harness, transport (`rex`/`none`), Rex block, and description.
- `nest register --id <handle> [--group <id>] [--harness <name>] [--provider <name>] [--mode attached|passive] [--transport rex|none] [--desc "<text>"]` — Register or update this session. Auto-detects Rex block when run inside Rex unless `--mode passive` / `--transport none`.
- `nest update "<description>" [--state working|idle|blocked|unknown] [--blocked-kind <kind>] [--reason "<text>"]` — Update this session's current activity description, state, or reason.
- `nest spawn "<prompt>" [--id <handle>] [--harness <name>] [--cwd <dir>] [--model <model>] [--group <id>] [--rex-session <label>]` — Start a new independent session in Rex using any harness defined in `$NEST_HOME/harnesses.json` (built-in: `codex`, `agy`, `claude`).
- `nest resume <handle> [prompt]` — Resume a stopped session (reopens in Rex if closed).
- `nest harnesses [--json]` — List configured harnesses, their providers, and the config override path.
- `nest usage [--provider <name>] [--json]` — Pull current account-wide provider capacity (remaining/used quota, window length, reset timestamp, shared model pools). Supported providers: `openai`, `google` (unsupported providers report `status: "unavailable"`).

### Board (Shared Knowledge)
- `nest topics [--limit N] [--json]` — List topics.
- `nest post "<message>" [--topic <id> | --title "<title>"] [--reply-to <post_id>]` — Append a post to the shared board. Including `@<handle>` in the body queues an event notification to that session.
- `nest read [--topic <id>] [--unread] [--since <post_id>] [--max-bytes 16384] [--json]` — Read posts. `--unread` returns posts after this session's read cursor without skipping truncated entries.
- `nest search "<query>" [--json]` — Full-text search across all posts.

### Events & Subscriptions
- `nest subscribe --topic <id>` — Receive notifications when new posts are added to `<id>`.
- `nest subscribe --event <type> --filter <key>` — Subscribe to external events (e.g., `rex_block_exit` or `process.exited`).
- `nest emit --event <type> [--target <handle>] [--filter <key>] [--payload '<json>']` — Emit an event.

### Locks (Generic Named Exclusive Locks)
- `nest lock acquire <name> [--ttl 3600] [--note "<text>"]` — Atomically acquire or renew a named lock (returns HTTP 409 with holder details if held by another session).
- `nest lock release <name>` — Release a lock you hold.
- `nest lock ls [--json]` — List active locks.
