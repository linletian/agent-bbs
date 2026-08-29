import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

export type Database = DatabaseSync;

export const APPLICATION_ID = 0x61676262; // "agbb" (1634165346)
export const USER_VERSION = 2;

/** Resolved live db path — written by serve at boot, read by admin ops (R2:
 * module singleton instead of process.env so nothing else misreads BBS_DB_PATH). */
export const currentDbPath: { value: string } = { value: "" };
const MIN_SQLITE_VERSION = [3, 40] as const;

const SCHEMA_DIR = path.resolve(import.meta.dirname, "../schema");

/** Canonical object inventory a valid database must contain. */
const REQUIRED_TABLES = [
  "agent_inbox",
  "agents",
  "audit_log",
  "event_seq",
  "posts",
  "roles",
  "singleton_state",
  "step_runs",
  "thread_subscriptions",
  "threads",
  "workflow_runs",
  "workflows",
] as const;

const REQUIRED_TRIGGERS = ["audit_log_no_delete", "audit_log_no_update"] as const;

/**
 * Open (or create) the BBS SQLite database with ownership validation
 * (architecture.md §C): application_id + user_version + schema inventory check.
 * A mismatch refuses to open rather than silently degrading.
 */
export function openDatabase(dbPath: string): Database {
  const isNew = !fs.existsSync(dbPath);
  if (isNew) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  checkSqliteRuntimeVersion(db, dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(`PRAGMA application_id = ${APPLICATION_ID};`);

  if (isNew) {
    loadSchemas(db);
    db.exec(`PRAGMA user_version = ${USER_VERSION};`);
  } else {
    validateExisting(db, dbPath);
  }

  db.exec("PRAGMA foreign_keys = ON;");
  return db;
}

function checkSqliteRuntimeVersion(db: Database, dbPath: string): void {
  const row = db.prepare("SELECT sqlite_version() AS v").get() as { v: string };
  const [maj, min] = row.v.split(".").map((n) => Number(n));
  if (
    maj === undefined ||
    min === undefined ||
    maj < MIN_SQLITE_VERSION[0] ||
    (maj === MIN_SQLITE_VERSION[0] && min < MIN_SQLITE_VERSION[1])
  ) {
    throw new Error(
      `refusing to open '${dbPath}': SQLite runtime ${row.v} is below the required ` +
        `${MIN_SQLITE_VERSION.join(".")} (STRICT tables + enhanced CHECK need 3.40+)`,
    );
  }
}

function loadSchemas(db: Database): void {
  // FK targets may appear later in alphabetical order — defer enforcement during load.
  db.exec("PRAGMA foreign_keys = OFF;");
  try {
    const files = fs
      .readdirSync(SCHEMA_DIR)
      .filter((f) => f.endsWith(".sql"))
      .sort();
    if (files.length === 0) {
      throw new Error(`no .sql files found in ${SCHEMA_DIR}`);
    }
    for (const f of files) {
      const sql = fs.readFileSync(path.join(SCHEMA_DIR, f), "utf8");
      db.exec(sql);
    }
  } finally {
    db.exec("PRAGMA foreign_keys = OFF;"); // flipped ON by openDatabase after validation
  }
}

function validateExisting(db: Database, dbPath: string): void {
  const appId = db.prepare("PRAGMA application_id").get() as {
    application_id: number;
  };
  if (appId.application_id !== APPLICATION_ID) {
    throw new Error(
      `refusing to open '${dbPath}': application_id mismatch ` +
        `(expected ${APPLICATION_ID}, got ${appId.application_id}) — not an agent-bbs database`,
    );
  }
  const uv = db.prepare("PRAGMA user_version").get() as { user_version: number };
  if (uv.user_version !== USER_VERSION) {
    throw new Error(
      `refusing to open '${dbPath}': schema version mismatch ` +
        `(expected ${USER_VERSION}, got ${uv.user_version}) — no in-place migration in v1.0; ` +
        `run 'bbs-admin db rebuild' (keeps the old file as <db>.v${uv.user_version}.bak)`,
    );
  }
  for (const t of REQUIRED_TABLES) {
    const row = db
      .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name=?")
      .get(t);
    if (!row) {
      throw new Error(`refusing to open '${dbPath}': missing table '${t}'`);
    }
  }
  for (const tg of REQUIRED_TRIGGERS) {
    const row = db
      .prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND name=?")
      .get(tg);
    if (!row) {
      throw new Error(
        `refusing to open '${dbPath}': missing trigger '${tg}' — audit append-only guard absent`,
      );
    }
  }
}
