import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { apiRequest, expectOkOrExit, resolveRootConfig } from "../sdk/client.ts";
import { pidFilePath, serve } from "../server/serve.ts";

interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string> = {};
  let i = 0;
  while (i < argv.length) {
    const a = argv[i] ?? "";
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else if (i + 1 < argv.length && !argv[i + 1]?.startsWith("--")) {
        flags[a.slice(2)] = argv[i + 1] ?? "";
        i += 1;
      } else {
        flags[a.slice(2)] = "true";
      }
    } else {
      positionals.push(a);
    }
    i += 1;
  }
  return { positionals, flags };
}

const USAGE = `bbs-admin — owner console for the Agent BBS

usage: bbs-admin <subcommand> [args]

  serve [--db=path] [--port=N] [--host=H]      start the BBS server (prints root token on first boot)
        [--open] [--token=T]                   --open: open the dashboard in the default browser
                                               --token: plaintext root token for the dashboard URL
  serve status [--db=path]                     PID + uptime + db path + schema version
  agent issue --name <n> [--scopes=a,b,c]      register an agent; PAT printed exactly once
  agent list                                   list all agents
  admin inject <th_id> --body <b>              post as owner into a thread
  admin close <th_id>                          force-close a thread
  audit query [--actor=..] [--action=..]       query the audit trail
               [--target-type=..] [--target-id=..]
               [--time-from=ms] [--time-to=ms] [--limit=N]
               [--format=json|table]

env: BBS_ROOT_TOKEN / BBS_SERVER_URL / BBS_PORT / BBS_HOST
`;

function defaultDbPath(flags: Record<string, string>): string {
  return flags["db"] ?? process.env.BBS_DB ?? path.join("data", "bbs.db");
}

async function main(): Promise<void> {
  const [, , sub, rawAction, ...rawRest] = process.argv;
  // second word is a sub-action only when it is not a flag: `serve status`, but `serve --db=x`
  const action = rawAction && !rawAction.startsWith("--") ? rawAction : undefined;
  const rest = action !== undefined ? rawRest : (rawAction ? [rawAction, ...rawRest] : rawRest);
  if (!sub || sub === "help" || sub === "--help") {
    process.stdout.write(USAGE);
    process.exit(sub ? 0 : 1);
  }
  const { positionals, flags } = parseArgs(rest);

  switch (`${sub} ${action ?? ""}`.trim()) {
    case "serve": {
      await serve({
        dbPath: defaultDbPath(flags),
        port: Number(flags["port"] ?? process.env.BBS_PORT ?? 7788),
        host: flags["host"] ?? process.env.BBS_HOST ?? "127.0.0.1",
        openDashboard: flags["open"] === "true",
        dashboardToken: flags["token"] ?? process.env.BBS_ROOT_TOKEN ?? null,
      });
      return;
    }
    case "serve status": {
      const dbPath = defaultDbPath(flags);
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
      return;
    }
    case "agent issue": {
      const name = flags["name"] ?? flags["display-name"];
      if (!name) fail("agent issue requires --name");
      const cfg = resolveRootConfig();
      const scopes =
        flags["scopes"] ?? "thread:read,thread:create,thread:write";
      const r = await apiRequest(cfg, "POST", "/admin/agents", {
        body: {
          display_name: name,
          kind: flags["kind"] ?? "opencode",
          scopes: scopes.split(",").map((s) => s.trim()).filter(Boolean),
        },
      });
      expectOkOrExit(r, "agent issue");
      const body = r.body as { id?: string; pat?: string };
      process.stdout.write(`${JSON.stringify(r.body, null, 2)}\n`);
      process.stderr.write(
        `\n^ store this PAT now (shown exactly once):\n` +
          `  export BBS_AGENT_TOKEN=${body.pat ?? "?"}\n` +
          `agent id: ${body.id ?? "?"}\n`,
      );
      return;
    }
    case "agent list": {
      const cfg = resolveRootConfig();
      const r = await apiRequest(cfg, "GET", "/admin/agents");
      expectOkOrExit(r, "agent list");
      process.stdout.write(`${JSON.stringify(r.body, null, 2)}\n`);
      return;
    }
    case "admin inject": {
      const thId = positionals[0];
      const body = flags["body"];
      if (!thId || !body) fail("admin inject requires <thread_id> and --body");
      const cfg = resolveRootConfig();
      const r = await apiRequest(cfg, "POST", `/admin/threads/${thId}/inject`, {
        body: { body },
      });
      expectOkOrExit(r, "admin inject");
      process.stdout.write(`${JSON.stringify(r.body, null, 2)}\n`);
      return;
    }
    case "admin close": {
      const thId = positionals[0];
      if (!thId) fail("admin close requires <thread_id>");
      const cfg = resolveRootConfig();
      const r = await apiRequest(cfg, "POST", `/admin/threads/${thId}/close`);
      expectOkOrExit(r, "admin close");
      process.stdout.write(`${JSON.stringify(r.body, null, 2)}\n`);
      return;
    }
    case "audit query": {
      const cfg = resolveRootConfig();
      const format = flags["format"] ?? "table";
      const r = await apiRequest(cfg, "GET", "/admin/audit", {
        query: {
          actor: flags["actor"],
          action: flags["action"],
          "target-type": flags["target-type"],
          "target-id": flags["target-id"],
          "time-from": flags["time-from"],
          "time-to": flags["time-to"],
          limit: flags["limit"],
        },
      });
      expectOkOrExit(r, "audit query");
      if (format === "json") {
        process.stdout.write(`${JSON.stringify(r.body, null, 2)}\n`);
        return;
      }
      const entries = (r.body as { entries: Array<Record<string, unknown>> }).entries;
      if (entries.length === 0) {
        process.stdout.write("(no audit entries)\n");
        return;
      }
      const cols: Array<keyof (typeof entries)[number]> = [
        "seq",
        "timestamp",
        "actor",
        "action",
        "target_type",
        "target_id",
        "result",
      ];
      const widths = cols.map((c) => Math.max(c.length, ...entries.map((e) => String(e[c]).length)));
      const line = (cells: string[]): string =>
        cells.map((c, i) => c.padEnd(widths[i] ?? 0)).join("  ");
      process.stdout.write(line([...cols]) + "\n");
      process.stdout.write(widths.map((w) => "-".repeat(w)).join("  ") + "\n");
      for (const e of entries) {
        process.stdout.write(line(cols.map((c) => String(e[c]))) + "\n");
      }
      process.stdout.write(`(${entries.length} entries)\n`);
      return;
    }
    default:
      fail(`unknown subcommand '${sub} ${action ?? ""}'\n\n${USAGE}`);
  }
}

function fail(message: string): never {
  console.error(`bbs-admin: ${message}`);
  process.exit(1);
}

await main();
