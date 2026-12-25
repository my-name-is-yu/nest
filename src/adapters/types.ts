import type { SessionRecord, SessionState } from "../types.ts";

export interface DeliverResult {
  status: "delivered" | "accepted" | "deferred" | "failed";
  reason?: string;
  permanent?: boolean;
}

export interface SpawnResult {
  native_id?: string | null;
  rex_session_id?: string | null;
  rex_block_id?: string | null;
  state: SessionState;
}

export interface AdapterCallbacks {
  onStateChange(sessionId: string, state: SessionState, source: string): void;
  onUsage(
    sessionId: string,
    delta: { turns?: number; tokens_in?: number; tokens_out?: number; tokens_cached?: number },
  ): void;
  onNativeId(sessionId: string, nativeId: string): void;
  onExternalEvent(eventType: string, filterKey: string, payload: Record<string, unknown>): void;
  onDeliverySettled(
    sessionId: string,
    deliveryIds: number[],
    outcome: { status: "delivered" | "failed" | "cancelled"; reason?: string; permanent?: boolean },
  ): void;
  onSessionError(sessionId: string, source: string, error: string, details?: Record<string, unknown>): void;
  onActivityReady(): void;
}
