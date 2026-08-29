import type { IncomingMessage, ServerResponse } from "node:http";
import type { Database } from "./db.ts";
import { authenticateAgent, verifyRootToken } from "./auth.ts";
import { ApiError, bearerToken } from "./http.ts";

// architecture.md §P: per-actor in-memory sliding-window limiter.
// Counters are intentionally NOT persisted — a crash resetting throttle state is
// acceptable (§P); 429 rejections are pre-handler throttling and are not audited
// (same rationale as the 401 exemption, architecture.md §J.1).

const WINDOW_MS = 60_000;
export const AGENT_LIMIT_PER_MIN = 60; // requirements.md §4.4 default
export const STATUS_REPORT_LIMIT_PER_MIN = 120; // wrapper heartbeat: own bucket (v1.0-plan M1)
/** SSE connection setup is one-shot per long-lived stream — generous own bucket (B5). */
export const SSE_LIMIT_PER_MIN = 30;

type Bucket = number[]; // request timestamps inside the window
const buckets = new Map<string, Bucket>();

/** Returns Retry-After seconds on denial (bucket untouched for this request), 0 when allowed. */
function take(bucketKey: string, limit: number, now: number): number {
  const arr = buckets.get(bucketKey) ?? [];
  const fresh = arr.filter((t) => now - t < WINDOW_MS);
  if (fresh.length >= limit) {
    buckets.set(bucketKey, fresh);
    const oldest = fresh[0] ?? now;
    return Math.max(1, Math.ceil((oldest + WINDOW_MS - now) / 1000));
  }
  fresh.push(now);
  buckets.set(bucketKey, fresh);
  return 0;
}

/** Opportunistic cleanup for agent churn (v1.0 ≤5 agents never triggers this). */
function pruneStaleBuckets(now: number): void {
  if (buckets.size < 64) return;
  for (const [key, arr] of buckets) {
    const newest = arr[arr.length - 1] ?? 0;
    if (now - newest >= WINDOW_MS) buckets.delete(key);
  }
}

/**
 * Central choke point called before any handler. Owner (root) is exempt (§P);
 * unauthenticated requests pass through to normal 401 handling.
 */
export function enforceRateLimit(
  db: Database,
  req: IncomingMessage,
  res: ServerResponse,
  pathName: string,
): void {
  const token = bearerToken(req);
  if (!token) return; // no identity — leave 401 semantics to the handler
  pruneStaleBuckets(Date.now());
  if (verifyRootToken(db, token)) return; // owner exempt (requirements.md §4.4)
  const agent = authenticateAgent(db, token);
  if (!agent) return; // unknown token — handler will 401

  const isHeartbeat = pathName === "/status/report";
  const isSseSetup = /^\/threads\/th_[0-9a-f]+\/stream$/.test(pathName);
  const limit = isHeartbeat
    ? STATUS_REPORT_LIMIT_PER_MIN
    : isSseSetup
      ? SSE_LIMIT_PER_MIN
      : AGENT_LIMIT_PER_MIN;
  const bucketKey = `${isHeartbeat ? "hb" : isSseSetup ? "sse" : "api"}:${agent.id}`;
  const retryAfter = take(bucketKey, limit, Date.now());
  if (retryAfter > 0) {
    res.setHeader("Retry-After", String(retryAfter));
    throw new ApiError(
      429,
      "rate_limited",
      `agent ${agent.id} exceeded ${limit} req/min${isHeartbeat ? " (status/report bucket)" : isSseSetup ? " (sse bucket)" : ""}; retry in ${retryAfter}s`,
    );
  }
}
