import type { Database } from "./db.ts";

/**
 * Allocate the next global monotonic seq (architecture.md §H.3).
 * Must be called inside the same transaction as the business write.
 */
export function nextSeq(db: Database): number {
  const row = db
    .prepare("INSERT INTO event_seq DEFAULT VALUES RETURNING id")
    .get() as { id: number };
  return row.id;
}
