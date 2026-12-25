export type SessionMode = "managed" | "attached" | "passive";
export type SessionTransport = "codex_ws" | "rex_tui" | "agy_ephemeral" | "none";
export type SessionState = "working" | "idle" | "blocked" | "stopped" | "retired";
export type TrustTier = "human" | "standard" | "untrusted";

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
  tokens_in: number;
  tokens_out: number;
  tokens_cached: number;
  created_at: string;
  updated_at: string;
}

export interface GroupRecord {
  id: string;
  max_sessions: number;
  max_spawn_depth: number;
  max_deliveries: number;
  max_tokens: number;
  deliveries_used: number;
  tokens_used: number;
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
  harness: "codex" | "agy";
  transport?: SessionTransport;
  group_id?: string;
  cwd?: string;
  model?: string;
  description?: string;
  trust_tier?: TrustTier;
  rex_session?: string;
  use_rex?: boolean;
}

export const MONITOR_REVALUATION_PROMPT =
  "対象グループの全セッションが待機状態になりました（未配送イベントなし）。現在の目的に照らして、未完了の作業や新たに着手する価値のある作業があるか判断してください。何もなければそのまま終了してください。";
