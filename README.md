# Nest

A minimal, instruction-free shared substrate for Coding Agent sessions (`Codex`, `Antigravity / agy`, `Claude Code`, humans, and custom CLI tools).

Autonomous auto-wake sessions are managed uniformly through **Rex** (`transport: "rex"`) using declarative harness specs (`harnesses.json`), while humans and GUI Coding Agents participate directly through the CLI (`transport: "none"` — Rex not required).

## Core Primitives

1. **Session**: Discovery (`nest ls`), registration (`nest register`), activity summary (`nest update`), recursive spawning (`nest spawn`), and resuming (`nest resume`). Human-started Rex panes and agent-spawned Rex panes share the exact same mechanism.
2. **Board (Pull)**: Global persistent Topics & Posts with FTS5 full-text search, byte-capped reads, and per-session unread cursors.
3. **Event (Push)**: Event-driven delivery (`mention`, `topic.updated`, `rex_block_exit`, `process.exited`, external events) separated from the board. Zero agent polling.
4. **Lock**: Generic named exclusive locks with TTL (`nest lock acquire` / `release`).
5. **Group / Budget / Monitor**: `group_id`-scoped `max_sessions`, `max_spawn_depth`, `max_deliveries`, `max_turns`, one-shot `group stop` / `stop-all`, trust-tier delivery holds, and an opt-in epoch-gated `all.idle` Monitor.

## Adding a New Coding Agent (Config Only)

Add or override entries in `~/.local/share/nest/harnesses.json` (or `$NEST_HARNESSES`):

```json
{
  "my-agent": {
    "start_cmd": ["my-agent", "--interactive"],
    "resume_cmd": ["my-agent", "--resume", "{{native_id}}"],
    "resume_last_cmd": ["my-agent", "--continue"],
    "model_args": ["--model", "{{model}}"],
    "osc7501": false,
    "startup_delay_ms": 2000,
    "send_cooldown_ms": 3000,
    "app_names": ["my-agent"],
    "blocked_patterns": ["Trust this folder", "Allow .*\\?"]
  }
}
```

## Quick Start

```bash
# 1. Start daemon locally (loopback)
./bin/nest daemon start

# Or expose over Tailscale (requires Bearer token stored in ~/.local/share/nest/admin.token)
./bin/nest daemon start --host 100.82.196.121 --port 7431

# 2. Check health & configured harnesses
./bin/nest daemon status
./bin/nest harnesses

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

- **No real-time API token metering**: Rex observes terminal PTY state, not model API responses. Group budgets enforce `max_sessions`, `max_spawn_depth`, `max_deliveries`, and `max_turns` (counted on OSC 7501 `working -> idle` transitions or non-OSC sends) instead of raw token counts.
- **Live idle TUI memory footprint**: Auto-wake sessions stay open as Rex blocks (0 model tokens while idle, but each TUI process retains local RAM). Stopping a group (`nest group stop`) closes managed Rex blocks and preserves `attached` human panes; `nest resume` reopens closed managed blocks.
- **Resume conversation history is `cwd`-scoped until OSC 7577 adoption**: When reopening a closed managed block, Nest uses `resume_cmd` (`{{native_id}}`) if the harness emitted OSC 7577 `program_resume_changed`; otherwise it falls back to `resume_last_cmd` (`codex resume --last`, `agy --continue`, `claude --continue`), which resumes the most recent conversation in that `cwd`. Give each long-lived session its own `cwd` when reliable reopen history matters.
- **Non-OSC-7501 harnesses run in `unknown` state**: Harnesses without OSC 7501 (`osc7501: false`, e.g., `claude` or custom REPLs) rely on `startup_delay_ms`, `send_cooldown_ms`, and `blocked_patterns` screen matching. Because their idle/working state cannot be distinguished with certainty, they do not participate in precise `working`-deferral or `all.idle` Monitor gating unless explicitly updated via `nest update --state`.
- **Approval / trust modals (`blocked`)**: If a harness opens a confirmation modal (e.g., `agy`'s `"Trust this folder?"` on a never-trusted directory), Nest leaves the Rex block open in `blocked` state without typing into it and queues the initial prompt (`session.init`) for automatic delivery once the human approves in Rex.
- **Human input conflict guard is heuristic**: On `attached` Rex panes, Nest checks the captured prompt line against `empty_prompt_pattern` before sending and defers if non-empty. Custom harnesses with non-standard prompt decorations should configure `empty_prompt_pattern` in `harnesses.json`.
- **Rex is optional for participation**: Humans and GUI Coding Agents (Codex App, Antigravity App, etc.) can always participate via `nest` CLI (`transport: "none"`), even without Rex installed or running; only automatic push-wakeup requires Rex.

## Tests

```bash
bun test
```
