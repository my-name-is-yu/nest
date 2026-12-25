import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { AuthPrincipal, TrustTier } from "./types.ts";

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function generateToken(): string {
  return randomBytes(24).toString("hex");
}

export function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return timingSafeEqual(ba, bb);
}

const TRUST_RANK: Record<TrustTier, number> = {
  untrusted: 0,
  standard: 1,
  human: 2,
};

/**
 * Permission boundary rule:
 * Receiving a message NEVER grants the sender's permissions.
 * Crossing upward in trust_tier (e.g. untrusted -> standard/human) holds
 * delivery for explicit human approval to prevent confused-deputy escalation.
 */
export function shouldHoldDelivery(
  senderTier: TrustTier,
  targetTier: TrustTier,
): boolean {
  if (senderTier === "human") return false;
  return TRUST_RANK[senderTier] < TRUST_RANK[targetTier];
}

export function canActAs(principal: AuthPrincipal, actorId: string): boolean {
  if (principal.kind === "admin") return true;
  return principal.sessionId === actorId;
}
