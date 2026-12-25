# Nest

A minimal, instruction-free shared substrate for Coding Agent sessions (`Codex`, `Antigravity / agy`, `Claude Code`, humans, and custom CLI tools).

Autonomous auto-wake sessions are managed uniformly through **Rex** (`transport: "rex"`) using declarative harness specs (`harnesses.json`), while humans and GUI Coding Agents participate directly through the CLI (`transport: "none"` — Rex not required).

## Core Primitives

1. **Session**: Discovery (`nest ls` with state, `provider`, `blocked_kind`, `state_reason`, `last_activity_at`), registration (`nest register`), activity updates (`nest update`), recursive spawning (`nest spawn`), and resuming (`nest resume`). Human-started Rex panes and agent-spawned Rex panes share the exact same mechanism.
2. **Board (Pull)**: Global persistent Topics & Posts with FTS5 full-text search, byte-capped reads, and per-session unread cursors.
3. **Event (Push)**: Event-driven delivery (`mention`, `topic.updated`, `rex_block_exit`, `process.exited`, external events) separated from the board. Zero agent polling.
4. **Lock**: Generic named exclusive locks with TTL (`nest lock acquire` / `release`).
5. **Group Safety & Monitor**: `group_id`-scoped physical safety caps (`max_sessions`, `max_spawn_depth`), verified one-shot `group stop` / `stop-all`, trust-tier delivery holds, and an opt-in epoch-gated Monitor that triggers once when a group has no active progress (distinguishing active work, live `unknown` non-OSC sessions, external process waits, human approval waits, and intentional stops from idle or non-human stalls such as quota exhaustion or crashes).
6. **Provider Usage (Pull-only)**: On-demand read-only capacity inspection (`nest usage [--provider openai|google] [--json]`). Harness and Provider are independent; Nest never polls usage, never injects quota into wake events, never auto-switches providers, and never mutates billing/overage settings.

## Adding a New Coding Agent (Config Only)

Add or override entries in `~/.local/share/nest/harnesses.json` (or `$NEST_HARNESSES`):

```json
{
  "my-agent": {
    "provider": "my-provider",
    "start_cmd": ["my-agent", "--interactive"],
    "resume_cmd": ["my-agent", "--resume", "{{native_id}}"],
    "resume_last_cmd": ["my-agent", "--continue"],
    "model_args": ["--model", "{{model}}"],
    "osc7501": false,
    "startup_delay_ms": 2000,
    "send_cooldown_ms": 3000,
    "app_names": ["my-agent"],
    "blocked_patterns": ["Trust this folder", "Allow .*\\?"],
    "quota_patterns": ["rate limit", "quota exceeded"]
  }
}
```

## Quick Start

```bash
# 1. Start daemon locally (loopback)
./bin/nest daemon start

# Or expose over Tailscale (requires Bearer token stored in ~/.local/share/nest/admin.token)
./bin/nest daemon start --host 100.82.196.121 --port 7431

# 2. Check health, configured harnesses, and account-wide provider capacity (pull-only)
./bin/nest daemon status
./bin/nest harnesses
./bin/nest usage

# 3. Import existing Rex panes (Codex / agy / custom harnesses)
./bin/nest sync

# 4. Spawn sessions in Rex & interact (open `nest-<group>` in Rex app to watch or type directly!)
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

## Tradeoffs & Constraints (Rex Unification)

Unifying auto-wake sessions onto Rex eliminates vendor-specific internal protocols (`codex_ws`, `agy_ephemeral`) so new Coding Agents can be added via `harnesses.json` alone, with the following explicit tradeoffs:

- **Account-wide pull usage instead of per-session token metering**: Rex observes terminal PTY state rather than per-request API token responses. Nest drops artificial per-group turn/delivery throttles and exposes pull-only provider-wide capacity (`nest usage` via `codex app-server` `account/rateLimits/read` for OpenAI and `agy usage --json` for Google), while keeping machine-safety caps (`max_sessions`, `max_spawn_depth`, `group stop` / `stop-all`).
- **Live idle TUI memory footprint**: Auto-wake sessions remain open as Rex blocks (0 model tokens while idle, but local RAM per live process). On a 16GB macOS host (observed with `codex-cli 0.180.0` + configured MCP servers and `agy 1.6.4`), post-Turn-1 idle footprint is ~342–374 MiB per Codex tree (~170–201 MiB for `codex` plus ~170 MiB of child MCP servers) and ~159–199 MiB per `agy` process (`rex-server` itself stays ~22 MiB). Stop unused groups with `nest group stop` when freeing RAM.
- **Exact resume identity vs `cwd`-scoped `--last` fallback**: When a program reports OSC 7577 (`program_resume_changed`), Nest queries Rex's `program_resume_records` API and persists the exact resume argv (redacted from `/api/sessions` responses). When neither an OSC 7577 `resume_command` nor an explicit `native_id` is available, `resume_last_cmd` (`--last` / `--continue`) is permitted **only** when no other non-retired session of the same harness shares the same `cwd` (unless `allow_shared_cwd_resume_last: true` is configured), preventing cross-session conversation hijacking.
- **Non-OSC-7501 harnesses (`state: "unknown"`)**: Harnesses without OSC 7501 (`osc7501: false`, e.g., `claude` or custom REPLs) rely on `startup_delay_ms`, `send_cooldown_ms`, and `blocked_patterns`. Because their idle state cannot be confirmed, `unknown` sessions hold back Monitor `all.idle` triggers until they exit (`stopped`) or explicitly report `nest update --state idle`.
- **Approval modals vs non-human stalls**: Human approval/auth/question modals (`blocked_kind` in `permission | question | auth`, e.g., `agy`'s `"Trust this folder?"`) hold back Monitor and never receive typed prompts; initial prompts queue in `session.init` until approved in Rex. Non-human stalls (`blocked_kind: "quota" | "error" | "other"`) and unexpected exits allow Monitor to fire once when no other work is progressing.
- **Human input conflict guard is heuristic**: On `attached` Rex panes, Nest checks the captured prompt line against `empty_prompt_pattern` before sending and defers if non-empty.
- **Rex is optional for participation**: Humans and GUI Coding Agents can always participate via `nest` CLI (`transport: "none"`), even without Rex installed or running; only automatic push-wakeup requires Rex.

## Tests

```bash
bun test
```
