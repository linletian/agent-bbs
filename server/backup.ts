import fs from "node:fs";
import path from "node:path";
import type { Database } from "./db.ts";
import { audit } from "./audit.ts";
import { ApiError, tx } from "./http.ts";

// Backup / export / audit archive (architecture.md §T, requirements.md §3.6).
// Backup = VACUUM INTO: atomic single-file snapshot including audit + seeds.
// Archive: Q7 manual-only; the archive action itself is audited. audit_log is
// append-only by trigger — the archive path briefly drops the DELETE guard and
// reinstates it in the same transaction.

export function backupDatabase(db: Database, dbPath: string, targetPath: string): { file: string; bytes: number } {
  if (fs.existsSync(targetPath)) {
    throw new ApiError(409, "backup_exists", `file already exists at ${targetPath}`);
  }
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  // audit before the snapshot: if the process dies between the two, the audit
  // row already records the attempt; a dangling snapshot without an audit row
  // is the worse asymmetry (B1). VACUUM INTO fails cleanly if the audit
  // transaction left the db mid-write — the whole call is one logical op.
  audit(db, {
    actor: "root",
    action: "backup.create",
    target_type: "database",
    target_id: dbPath,
    payload: { db_path: dbPath, target: targetPath, phase: "pre-snapshot" },
    result: { ok: true },
  });
  // VACUUM INTO cannot target an existing file — atomic snapshot
  db.exec(`VACUUM INTO '${targetPath.replace(/'/g, "''")}'`);
  const bytes = fs.statSync(targetPath).size;
  return { file: targetPath, bytes };
}

export interface ArchiveResult {
  archived: number;
  file: string;
}

/**
 * Move audit rows older than `beforeMs` into an archive file and delete them
 * from the live table. The delete trigger is dropped and reinstated within the
 * same transaction — business code still has no UPDATE/DELETE path (AC-5).
 */
export function archiveAuditLog(db: Database, archiveDir: string, beforeMs: number): ArchiveResult {
  const rows = db
    .prepare("SELECT seq, actor, action, target_type, target_id, timestamp, payload_snapshot, result, error FROM audit_log WHERE timestamp < ? ORDER BY seq ASC")
    .all(beforeMs) as unknown as Array<Record<string, unknown>>;
  if (rows.length === 0) {
    throw new ApiError(409, "nothing_to_archive", `no audit rows older than ${beforeMs}`);
  }
  fs.mkdirSync(archiveDir, { recursive: true });
  const file = path.join(archiveDir, `audit-archive-${beforeMs}.jsonl`);
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

  tx(db, () => {
    db.exec("DROP TRIGGER IF EXISTS audit_log_no_delete;");
    db.prepare("DELETE FROM audit_log WHERE timestamp < ?").run(beforeMs);
    db.exec(`CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only: DELETE denied');
END;`);
    audit(db, {
      actor: "root",
      action: "audit.archive",
      target_type: "audit_log",
      target_id: file,
      payload: { before: beforeMs, archived: rows.length, file },
      result: { ok: true },
    });
  });
  return { archived: rows.length, file };
}

export interface ExportedThread {
  title: string;
  id: string;
  state: string;
  owner_agent_id: string;
  created_at: number;
  posts: Array<{ seq: number; id: string; author_kind: string; author: string; pinned: boolean; created_at: string; body: string }>;
}

/** Structured, portable single-thread export (requirements.md §3.6). */
export function exportThreadText(db: Database, threadId: string): string {
  const thread = db.prepare("SELECT id, owner_agent_id, title, state, created_at FROM threads WHERE id = ?").get(threadId) as
    | { id: string; owner_agent_id: string; title: string; state: string; created_at: number }
    | undefined;
  if (!thread) {
    throw new ApiError(404, "thread_not_found", `thread '${threadId}' does not exist`);
  }
  const posts = db
    .prepare(
      `SELECT seq, id, author_kind, author_agent_id, author_role_id, body, pinned, created_at
       FROM posts WHERE thread_id = ? ORDER BY seq ASC`,
    )
    .all(threadId) as unknown as Array<{
    seq: number;
    id: string;
    author_kind: string;
    author_agent_id: string | null;
    author_role_id: string | null;
    body: string;
    pinned: number;
    created_at: number;
  }>;
  const lines: string[] = [];
  lines.push(`# ${thread.title}`);
  lines.push(`- thread_id: ${thread.id}`);
  lines.push(`- state: ${thread.state}`);
  lines.push(`- owner: ${thread.owner_agent_id}`);
  lines.push(`- created_at: ${new Date(thread.created_at).toISOString()}`);
  lines.push(`- posts: ${posts.length}`);
  lines.push("");
  for (const p of posts) {
    const author =
      p.author_kind === "root"
        ? "root"
        : p.author_kind === "role_instance"
          ? (p.author_role_id ?? "unknown-role")
          : (p.author_agent_id ?? "unknown-agent");
    lines.push(`## [${p.seq}] ${p.id} by ${author}${p.pinned === 1 ? " (pinned)" : ""}`);
    lines.push(`at ${new Date(p.created_at).toISOString()}`);
    lines.push("");
    lines.push(p.body);
    lines.push("");
  }
  return lines.join("\n");
}
