import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { openDatabase, type Database } from "../../../server/db.ts";
import { audit } from "../../../server/audit.ts";
import { pidFilePath } from "../../../server/serve.ts";
import { defaultDbPath, fail, type CommandContext } from "../shared.ts";

/** Refuse a live rebuild: the running server would keep writing to the renamed (old) inode. */
function assertServerStopped(dbPath: string): void {
  const pidFile = pidFilePath(dbPath);
  if (!fs.existsSync(pidFile)) return;
  try {
    const info = JSON.parse(fs.readFileSync(pidFile, "utf8")) as { pid: number };
    process.kill(info.pid, 0);
    fail(
      `server pid ${info.pid} is still running (pidfile ${pidFile}) — stop it before 'db rebuild'`,
    );
  } catch {
    /* stale pidfile (process gone) or unreadable — safe to proceed */
  }
}

function sidecarPaths(dbPath: string): string[] {
  return [`${dbPath}-wal`, `${dbPath}-shm`];
}

export function dbRebuildCommand(ctx: CommandContext): void {
  const dbPath = defaultDbPath(ctx.flags);
  if (!fs.existsSync(dbPath)) {
    fail(`no database at ${dbPath} — nothing to rebuild`);
  }
  assertServerStopped(dbPath);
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
  for (const side of sidecarPaths(dbPath)) {
    if (fs.existsSync(side)) fs.renameSync(side, `${bak}${side.slice(dbPath.length)}`);
  }

  let db: Database | null = null;
  try {
    db = openDatabase(dbPath);
    audit(db, {
      actor: "root",
      action: "config.change",
      target_type: "database",
      target_id: dbPath,
      payload: { op: "db.rebuild", from_version: oldVersion, backup: bak },
      result: { ok: true },
    });
    db.close();
  } catch (e) {
    // roll back: discard the half-initialized new db, restore the backup untouched
    try {
      db?.close();
    } catch {
      /* already closed */
    }
    for (const f of [dbPath, ...sidecarPaths(dbPath)]) {
      if (fs.existsSync(f)) fs.rmSync(f);
    }
    fs.renameSync(bak, dbPath);
    for (const side of sidecarPaths(dbPath)) {
      const renamed = `${bak}${side.slice(dbPath.length)}`;
      if (fs.existsSync(renamed)) fs.renameSync(renamed, side);
    }
    fail(`rebuild failed — original database restored at ${dbPath}: ${String(e)}`);
  }
  process.stdout.write(
    `${JSON.stringify({ rebuilt: true, from_version: oldVersion, backup: bak }, null, 2)}\n`,
  );
}
