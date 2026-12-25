export type SessionMode = "managed" | "attached" | "passive";
export type SessionTransport = "rex" | "none";
export type SessionState = "working" | "idle" | "blocked" | "unknown" | "stopped" | "retired";
export type TrustTier = "human" | "standard" | "untrusted";

export interface HarnessConfig {
  name: string;
  /** Command argv template to launch a fresh interactive TUI inside Rex. */
  start_cmd: string[];
  /** Command argv template to resume a known {{native_id}} (e.g. OSC 7577 or --native-id). */
  resume_cmd?: string[];
  /** Fallback command argv template to resume most recent session in cwd when native_id is unknown. */
  resume_last_cmd?: string[];
  /** Optional CLI flag for model selection (e.g. ["-m", "{{model}}"] or ["--model", "{{model}}"]). */
  model_args?: string[];
  /** Extra args appended when session trust_tier === "untrusted". */
  untrusted_args?: string[];
  /** Optional extra environment variables for the launched command. */
  env?: Record<string, string>;
  /** Whether the harness emits OSC 7501 (program_status) in Rex. Defaults to true. */
  osc7501?: boolean;
  /** How long spawn waits for OSC 7501 idle/done before falling back or surfacing blocked. */
  startup_timeout_ms?: number;
  /** Fixed settle delay (ms) used for non-OSC-7501 harnesses before initial send. */
  startup_delay_ms?: number;
  /** Minimum interval (ms) between sends for non-OSC-7501 harnesses. */
  send_cooldown_ms?: number;
  /** Policy when OSC 7501 reports working: "defer" (safe non-destructive default) or "send". */
  working_delivery?: "defer" | "send";
  /** Key sent after `rex send` to submit the message (default: "enter"). */
  submit_key?: string;
  /** Keys sent before closing a managed block on interrupt/stop (default: ["escape", "ctrl+c"]). */
  interrupt_keys?: string[];
  /** OSC 7501 app names or foreground process names that identify this harness during `nest sync`. */
  app_names?: string[];
  /** Regex matching an empty/idle input line in `rex capture` (guards attached sessions against typing over human input). */
  empty_prompt_pattern?: string;
  /** Regexes matching approval/trust/auth modals in `rex capture` (guards both OSC-7501 and non-OSC-7501 harnesses). */
  blocked_patterns?: string[];
}

export interface SessionRecord {
  id: string;
  group_id: string;
  harness: string;
  mode: SessionMode;
  transport: SessionTransport;
  native_id: string | null;
  rex_session_id: string | null;
  rex_block_id: string | null;
  cwd: string;
  model: string | null;
  description: string;
  state: SessionState;
  trust_tier: TrustTier;
  created_by: string;
  spawn_depth: number;
  last_read_seq: number;
  turns_used: number;
  created_at: string;
  updated_at: string;
}

export interface GroupRecord {
  id: string;
  max_sessions: number;
  max_spawn_depth: number;
  max_deliveries: number;
  max_turns: number;
  deliveries_used: number;
  turns_used: number;
  stopped: boolean;
  monitor_session_id: string | null;
  monitor_enabled: boolean;
  monitor_max_wakes: number;
  monitor_wakes_without_work: number;
  last_activity_seq: number;
  last_monitor_seq: number;
  updated_at: string;
}

export interface TopicRecord {
  id: number;
  title: string;
  author: string;
  created_at: string;
  updated_at: string;
  post_count?: number;
  latest_excerpt?: string;
}

export interface PostRecord {
  id: number;
  topic_id: number;
  topic_title?: string;
  author: string;
  body: string;
  reply_to: number | null;
  mentions: string[];
  created_at: string;
}

export interface EventRecord {
  seq: number;
  type: string;
  source: string;
  group_id: string | null;
  payload: Record<string, unknown>;
  created_at: string;
}

export type DeliveryStatus =
  | "pending"
  | "held"
  | "delivering"
  | "delivered"
  | "failed"
  | "cancelled";

export interface DeliveryRecord {
  id: number;
  event_seq: number;
  target_session: string;
  status: DeliveryStatus;
  attempts: number;
  last_error: string | null;
  created_at: string;
  delivered_at: string | null;
  event?: EventRecord;
}

export interface SubscriptionRecord {
  id: number;
  session_id: string;
  event_type: string;
  filter_key: string;
  created_at: string;
}

export interface LockRecord {
  name: string;
  owner: string;
  version: number;
  ttl_seconds: number;
  acquired_at: string;
  expires_at: string;
  note: string;
}

export interface AuthPrincipal {
  kind: "admin" | "session";
  sessionId?: string;
  trustTier: TrustTier;
}

export interface SpawnRequest {
  id?: string;
  prompt: string;
  harness: string;
  group_id?: string;
  cwd?: string;
  model?: string;
  description?: string;
  trust_tier?: TrustTier;
  rex_session?: string;
}

export interface DeliverResult {
  status: "delivered" | "deferred" | "failed";
  reason?: string;
  permanent?: boolean;
}

export const MONITOR_REVALUATION_PROMPT =
  "対象グループの全セッションが待機状態になりました（未配送イベントなし）。現在の目的に照らして、未完了の作業や新たに着手する価値のある作業があるか判断してください。何もなければそのまま終了してください。";
