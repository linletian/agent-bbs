import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import process from "node:process";
import { spawn } from "node:child_process";
import { openDatabase, currentDbPath } from "./db.ts";
import { bootstrapOwner } from "./auth.ts";
import { routeRequest } from "./routes.ts";
import { noteRequest } from "./statusboard.ts";
import { runSeeds } from "./seeds.ts";
import { recoverWorkflowRuns, resumeEngine } from "./engine.ts";
import { closeAllStreams } from "./sse.ts";
import { AGENT_KINDS } from "./auth.ts";
import { assertKindListsConsistent } from "./adapter-eligibility.ts";
import { registeredKinds } from "../adapters/registry.ts";

export interface ServeOptions {
  dbPath: string;
  port: number;
  host: string;
  /** --open: launch the system browser on the dashboard URL once listening */
  openDashboard?: boolean;
  /** plaintext root token supplied by the caller (--token / BBS_ROOT_TOKEN);
   *  only used to compose the dashboard URL, never persisted or logged elsewhere */
  dashboardToken?: string | null;
}

export function pidFilePath(dbPath: string): string {
  return path.join(path.dirname(dbPath), "bbs.pid");
}

export async function serve(opts: ServeOptions): Promise<void> {
  // kind drift guard (评审 C4): AGENT_KINDS vs eligibility loaders vs registry
  assertKindListsConsistent(AGENT_KINDS);
  assertKindListsConsistent(registeredKinds());
  const db = openDatabase(opts.dbPath);
  // resolved live db path for admin ops (backup audit rows trace the actual file)
  currentDbPath.value = path.resolve(opts.dbPath);
  const rootToken = bootstrapOwner(db);
  const seeded = runSeeds(db);
  if (seeded > 0) {
    console.log(`ts=${new Date().toISOString()} msg="seeds applied" rows=${seeded}`);
  }
  const recovered = recoverWorkflowRuns(db);
  if (recovered.nonTerminalRuns > 0 || recovered.pendingSteps > 0 || recovered.skippedAfterRecovery > 0) {
    console.log(
      `ts=${new Date().toISOString()} msg="workflow recovery" non_terminal_runs=${recovered.nonTerminalRuns} pending_steps=${recovered.pendingSteps} skipped_after_recovery=${recovered.skippedAfterRecovery}`,
    );
  }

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
      noteRequest();
      console.log(
        `ts=${new Date().toISOString()} method=${req.method} path=${req.url} ` +
          `status=${res.statusCode} ms=${Date.now() - started}`,
      );
    });
    void routeRequest(db, req, res);
  });

  const shutdown = (): void => {
    closeAllStreams(); // B3: end SSE clients deterministically on shutdown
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
  resumeEngine(db); // start draining any recovered runs

  // Dashboard URL. The plaintext token is only ever composed into this URL when
  // this process actually holds it (first-boot generation, --token or
  // BBS_ROOT_TOKEN). On later boots without it we cannot conjure the token —
  // the hash-only store wins — so surface a fill-in template instead.
  const dashboardToken = rootToken ?? opts.dashboardToken ?? null;
  const dashboardUrl =
    `http://${opts.host}:${opts.port}/dashboard` +
    (dashboardToken ? `?token=${dashboardToken}` : "?token=<ROOT_TOKEN>");
  console.log(
    `ts=${new Date().toISOString()} msg="dashboard available" url=${dashboardUrl}` +
      (dashboardToken ? "" : ` hint="re-run with --token=$BBS_ROOT_TOKEN to embed the token"`),
  );
  if (opts.openDashboard) {
    try {
      // zero-dep best-effort opener; failures must never disturb serve
      const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
      const args = process.platform === "win32" ? ["/c", "start", "", dashboardUrl] : [dashboardUrl];
      spawn(cmd, args, { detached: true, stdio: "ignore" }).on("error", () => {}).unref();
    } catch {
      /* ignore */
    }
  }
}
