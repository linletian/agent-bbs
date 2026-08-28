import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../../../server/db.ts";
import { audit } from "../../../server/audit.ts";
import { defaultDbPath, fail, type CommandContext } from "../shared.ts";

export function dbRebuildCommand(ctx: CommandContext): void {
  const dbPath = defaultDbPath(ctx.flags);
  if (!fs.existsSync(dbPath)) {
    fail(`no database at ${dbPath} — nothing to rebuild`);
  }
  let oldVersion: number | null = null;
  try {
    const ro = new DatabaseSync(dbPath, { readOnly: true });
    oldVersion = (ro.prepare("PRAGMA user_version").get() as { user_version: number })
      .user_version;
    ro.close();
  } catch {
    /* unreadable — rebuild anyway */
  }
  const bak = `${dbPath}.v${oldVersion ?? 0}.bak`;
  if (fs.existsSync(bak)) {
    fail(`backup already exists at ${bak} — remove or rename it first`);
  }
  fs.renameSync(dbPath, bak);
  for (const suffix of ["-wal", "-shm"]) {
    const side = `${dbPath}${suffix}`;
    if (fs.existsSync(side)) fs.renameSync(side, `${bak}${suffix}`);
  }
  const db = openDatabase(dbPath);
  audit(db, {
    actor: "root",
    action: "config.change",
    target_type: "database",
    target_id: dbPath,
    payload: { op: "db.rebuild", from_version: oldVersion, backup: bak },
    result: { ok: true },
  });
  db.close();
  process.stdout.write(
    `${JSON.stringify({ rebuilt: true, from_version: oldVersion, backup: bak }, null, 2)}\n`,
  );
}
