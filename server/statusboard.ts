import type { Database } from "./db.ts";
import { listAgents } from "./auth.ts";
import { queryAudit } from "./audit.ts";

/**
 * In-memory status board powering GET /dashboard (demo telemetry only).
 *
 * Deliberately ephemeral: NO database table, NO audit rows. The audit trail
 * (§J) records business operations; this buffer records "what is a process
 * doing right now", reported by wrappers over HTTP (POST /status/report).
 * A server restart clears it — wrappers repopulate within one poll cycle,
 * so treating it as disposable keeps the write path untouched and the
 * schema frozen.
 */

export interface StatusAction {
  ts: number;
  kind: string;
  label: string;
}

interface AgentBoardState {
  /** newest first, capped at RECENT_LIMIT */
  recent: StatusAction[];
  lastPollTs: number | null;
}

const RECENT_LIMIT = 4;
/** agents silent longer than this render as offline */
export const STALE_MS = 30_000;

const boards = new Map<string, AgentBoardState>();
const startedAt = Date.now();
let reqCount = 0;

/** Record a meaningful agent action (ring buffer, newest first). */
export function reportAction(agentId: string, kind: string, label: string): void {
  const b = getBoard(agentId);
  b.recent.unshift({ ts: Date.now(), kind, label });
  if (b.recent.length > RECENT_LIMIT) b.recent.length = RECENT_LIMIT;
}

/** Record an empty-poll heartbeat: shown as "checked Ns ago", never a card action. */
export function reportPollHeartbeat(agentId: string): void {
  getBoard(agentId).lastPollTs = Date.now();
}

function getBoard(agentId: string): AgentBoardState {
  let b = boards.get(agentId);
  if (!b) {
    b = { recent: [], lastPollTs: null };
    boards.set(agentId, b);
  }
  return b;
}

/** Called once per completed HTTP response from the access-log hook in serve.ts. */
export function noteRequest(): void {
  reqCount += 1;
}

export interface DashboardSnapshot {
  server: {
    uptime_s: number;
    req_count: number;
    last_seq: number;
    recent_audit: Array<{ seq: number; ts: number; actor: string; action: string; result: string }>;
  };
  agents: Array<{
    id: string;
    name: string;
    status: "working" | "idle" | "error" | "offline";
    recent: StatusAction[];
    last_poll_ts: number | null;
  }>;
}

const ERROR_KINDS = new Set(["timeout", "error", "backoff"]);

/**
 * Derive a per-agent display status. Liveness = freshest of (last action,
 * last poll heartbeat) — poll heartbeats keep firing every 15s during long
 * LLM invokes, so a busy agent never goes stale while alive; a dead one
 * stops reporting and crosses STALE_MS into offline. Status kind comes from
 * the newest action: thinking-in-flight > working, failure > error,
 * everything else terminal > idle.
 */
function deriveStatus(recent: StatusAction[], lastPollTs: number | null): DashboardSnapshot["agents"][number]["status"] {
  const latest = recent[0];
  const activityTs = Math.max(latest?.ts ?? 0, lastPollTs ?? 0);
  if (activityTs === 0 || Date.now() - activityTs > STALE_MS) return "offline";
  if (!latest) return "idle";
  if (latest.kind === "thinking") return "working";
  if (ERROR_KINDS.has(latest.kind)) {
    // a successful poll heartbeat strictly AFTER the failure proves the main
    // loop has completed a clean cycle again — calm again, keep error visible
    // only while it is the freshest thing happening
    if (lastPollTs !== null && lastPollTs > latest.ts) return "idle";
    return "error";
  }
  return "idle";
}

export function snapshot(db: Database): DashboardSnapshot {
  const lastSeqRow = db.prepare("SELECT COALESCE(MAX(id), 0) AS v FROM event_seq").get() as {
    v: number;
  };
  const recentAudit = queryAudit(db, { limit: 3 }).reverse().map((e) => ({
    seq: e.seq,
    ts: e.timestamp,
    actor: e.actor,
    action: e.action,
    result: e.result,
  }));
  return {
    server: {
      uptime_s: Math.round((Date.now() - startedAt) / 1000),
      req_count: reqCount,
      last_seq: lastSeqRow.v,
      recent_audit: recentAudit,
    },
    agents: listAgents(db).map((a) => {
      const b = boards.get(a.id);
      const recent = b?.recent ?? [];
      return {
        id: a.id,
        name: a.display_name || a.id,
        status: deriveStatus(recent, b?.lastPollTs ?? null),
        recent: recent.slice(0, 3),
        last_poll_ts: b?.lastPollTs ?? null,
      };
    }),
  };
}
