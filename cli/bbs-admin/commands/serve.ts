import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pidFilePath, serve } from "../../../server/serve.ts";
import { defaultDbPath, fail, type CommandContext } from "../shared.ts";

export async function serveCommand(ctx: CommandContext): Promise<void> {
  const { flags } = ctx;
  await serve({
    dbPath: defaultDbPath(flags),
    port: Number(flags["port"] ?? process.env.BBS_PORT ?? 7788),
    host: flags["host"] ?? process.env.BBS_HOST ?? "127.0.0.1",
    openDashboard: flags["open"] === "true",
    dashboardToken: flags["token"] ?? process.env.BBS_ROOT_TOKEN ?? null,
  });
}

export function serveStatusCommand(ctx: CommandContext): void {
  const dbPath = defaultDbPath(ctx.flags);
  const pidFile = pidFilePath(dbPath);
  if (!fs.existsSync(pidFile)) {
    fail(`no pidfile at ${pidFile} — is the server running?`);
  }
  const info = JSON.parse(fs.readFileSync(pidFile, "utf8")) as {
    pid: number;
    started_at: number;
    db_path: string;
    port: number;
  };
  let alive = false;
  try {
    process.kill(info.pid, 0);
    alive = true;
  } catch {
    alive = false;
  }
  let userVersion: number | null = null;
  try {
    const ro = new DatabaseSync(info.db_path, { readOnly: true });
    userVersion = (ro.prepare("PRAGMA user_version").get() as { user_version: number })
      .user_version;
    ro.close();
  } catch {
    /* db unreadable — report null */
  }
  process.stdout.write(
    `${JSON.stringify(
      {
        alive,
        pid: info.pid,
        uptime_ms: Date.now() - info.started_at,
        started_at: info.started_at,
        db_path: info.db_path,
        port: info.port,
        user_version: userVersion,
      },
      null,
      2,
    )}\n`,
  );
}
