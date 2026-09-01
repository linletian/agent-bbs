import type { Database } from "./db.ts";

export type AuditResult = { ok: true } | { ok: false; error: string };

/**
 * The single audit entry point (requirements.md §0.3, architecture.md §J).
 * Every write operation — success or failure — goes through here and nowhere else.
 * `payload_snapshot` is mandatory: the full request body snapshot, not just an action name.
 */
export function audit(
  db: Database,
  entry: {
    actor: string; // "root" | "ag_xxx" | "role:role_xxx"
    action: string;
    target_type: string;
    target_id: string;
    payload: unknown;
    result: AuditResult;
    timestamp?: number;
  },
): void {
  const seqRow = db
    .prepare("INSERT INTO event_seq DEFAULT VALUES RETURNING id")
    .get() as { id: number };
  const result =
    entry.result.ok ? "ok" : (`error:${entry.result.error}` as const);
  db.prepare(
    `INSERT INTO audit_log
       (seq, actor, action, target_type, target_id, timestamp, payload_snapshot, result, error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    seqRow.id,
    entry.actor,
    entry.action,
    entry.target_type,
    entry.target_id,
    entry.timestamp ?? Date.now(),
    JSON.stringify(entry.payload ?? null),
    result,
    entry.result.ok ? null : entry.result.error,
  );
}

export interface AuditQueryFilter {
  actor?: string | undefined;
  action?: string | undefined; // exact match for MVP (pattern matching deferred)
  target_type?: string | undefined;
  target_id?: string | undefined;
  time_from?: number | undefined;
  time_to?: number | undefined;
  limit?: number | undefined;
  /**
   * "desc" returns the newest rows first; default "asc" (oldest-first, CLI).
   * Constraint for console/dashboard aggregations: always pass order:"desc"
   * when you want the LATEST rows — ASC + LIMIT yields the oldest ones, and
   * reversing them afterwards does NOT fix the window (this exact mistake
   * shipped once: M6 review #1).
   */
  order?: "asc" | "desc" | undefined;
}

export interface AuditRow {
  seq: number;
  actor: string;
  action: string;
  target_type: string;
  target_id: string;
  timestamp: number;
  payload_snapshot: string;
  result: string;
  error: string | null;
}

export function queryAudit(db: Database, filter: AuditQueryFilter): AuditRow[] {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (filter.actor !== undefined) {
    where.push("actor = ?");
    params.push(filter.actor);
  }
  if (filter.action !== undefined) {
    where.push("action = ?");
    params.push(filter.action);
  }
  if (filter.target_type !== undefined) {
    where.push("target_type = ?");
    params.push(filter.target_type);
  }
  if (filter.target_id !== undefined) {
    where.push("target_id = ?");
    params.push(filter.target_id);
  }
  if (filter.time_from !== undefined) {
    where.push("timestamp >= ?");
    params.push(filter.time_from);
  }
  if (filter.time_to !== undefined) {
    where.push("timestamp <= ?");
    params.push(filter.time_to);
  }
  const order = filter.order === "desc" ? "DESC" : "ASC";
  const sql = `SELECT * FROM audit_log ${
    where.length ? "WHERE " + where.join(" AND ") : ""
  } ORDER BY seq ${order} LIMIT ?`;
  params.push(filter.limit ?? 1000);
  return db.prepare(sql).all(...params) as unknown as AuditRow[];
}
