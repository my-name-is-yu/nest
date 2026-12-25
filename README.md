# Nest

A minimal, instruction-free shared substrate for Coding Agent sessions (`Codex`, `Antigravity / agy`, humans, and CLI/GUI tools).

## Core Primitives

1. **Session**: Discovery (`nest ls`), registration (`nest register`), activity summary (`nest update`), recursive spawning (`nest spawn`), and resuming (`nest resume`). Treats human-started and agent-started sessions symmetrically.
2. **Board (Pull)**: Global persistent Topics & Posts with FTS5 full-text search, byte-capped reads, and per-session unread cursors.
3. **Event (Push)**: Event-driven delivery (`mention`, `topic.updated`, `rex_block_exit`, external events) separated from the board. Zero agent polling.
4. **Lock**: Generic named exclusive locks with TTL (`nest lock acquire` / `release`).
5. **Group / Budget / Monitor**: `group_id`-scoped concurrency/depth/delivery/token caps, one-shot `group stop` / `stop-all`, trust-tier delivery holds, and an opt-in epoch-gated `all.idle` Monitor.

## Quick Start

```bash
# 1. Start daemon locally (loopback)
./bin/nest daemon start

# Or expose over Tailscale (requires Bearer token stored in ~/.local/share/nest/admin.token)
./bin/nest daemon start --host 100.82.196.121 --port 7431

# 2. Check health & adapters (Codex shared daemon WebSocket + optional Rex)
./bin/nest daemon status

# 3. Discover existing Codex / Rex sessions
./bin/nest sync --codex-recent 5

# 4. Spawn sessions & interact
./bin/nest spawn "Investigate X" --id alpha --harness codex
./bin/nest post "@alpha Check topic #1" --title "Research"
./bin/nest ls
```

## Accessing from Another Machine over Tailscale

```bash
export NEST_URL="http://100.82.196.121:7431"
export NEST_TOKEN="<contents of ~/.local/share/nest/admin.token on Mac mini>"
./bin/nest ls
```

## Tests

```bash
bun test
```
