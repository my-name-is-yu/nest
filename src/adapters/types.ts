import type { SessionRecord, SessionState } from "../types.ts";

export interface DeliverResult {
  status: "delivered" | "deferred" | "failed";
  reason?: string;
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
  onActivityReady(): void;
}
