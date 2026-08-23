import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import process from "node:process";
import { openDatabase } from "./db.ts";
import { bootstrapOwner } from "./auth.ts";
import { routeRequest } from "./routes.ts";

export interface ServeOptions {
  dbPath: string;
  port: number;
  host: string;
}

export function pidFilePath(dbPath: string): string {
  return path.join(path.dirname(dbPath), "bbs.pid");
}

export async function serve(opts: ServeOptions): Promise<void> {
  const db = openDatabase(opts.dbPath);
  const rootToken = bootstrapOwner(db);

  if (rootToken) {
    // OUTPUT CONTRACT: scripts/smoke.sh extracts the root token via
    // grep -o 'ROOT_TOKEN=[^ ]*'. Keep the "ROOT_TOKEN=<token>" line format intact.
    console.log("===============================================================");
    console.log("FIRST BOOT: owner root token generated — shown exactly once.");
    console.log(`ROOT_TOKEN=${rootToken}`);
    console.log("Store it now (export BBS_ROOT_TOKEN=...). It cannot be recovered.");
    console.log("===============================================================");
  }

  const pidInfo = {
    pid: process.pid,
    started_at: Date.now(),
    db_path: path.resolve(opts.dbPath),
    port: opts.port,
  };
  const pidFile = pidFilePath(opts.dbPath);
  fs.writeFileSync(pidFile, JSON.stringify(pidInfo));

  const server = http.createServer((req, res) => {
    const started = Date.now();
    res.on("finish", () => {
      console.log(
        `ts=${new Date().toISOString()} method=${req.method} path=${req.url} ` +
          `status=${res.statusCode} ms=${Date.now() - started}`,
      );
    });
    void routeRequest(db, req, res);
  });

  const shutdown = (): void => {
    try {
      fs.unlinkSync(pidFile);
    } catch {
      /* pidfile already gone */
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await new Promise<void>((resolve) => {
    server.listen(opts.port, opts.host, () => resolve());
  });
  console.log(
    `ts=${new Date().toISOString()} msg="bbs serving" url=http://${opts.host}:${opts.port} db=${path.resolve(opts.dbPath)}`,
  );
}
