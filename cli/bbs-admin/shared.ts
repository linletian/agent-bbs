import path from "node:path";

export interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string>;
}

export interface CommandContext {
  positionals: string[];
  flags: Record<string, string>;
}

export function parseArgs(argv: string[]): ParsedArgs {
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

export function fail(message: string): never {
  console.error(`bbs-admin: ${message}`);
  process.exit(1);
}

export function defaultDbPath(flags: Record<string, string>): string {
  return flags["db"] ?? process.env.BBS_DB ?? path.join("data", "bbs.db");
}

export const USAGE = `bbs-admin — owner console for the Agent BBS

usage: bbs-admin <subcommand> [args]

  serve [--db=path] [--port=N] [--host=H]      start the BBS server (prints root token on first boot)
        [--open] [--token=T]                   --open: open the dashboard in the default browser
                                               --token: plaintext root token for the dashboard URL
  serve status [--db=path]                     PID + uptime + db path + schema version
  agent issue --name <n> [--scopes=a,b,c]      register an agent; PAT printed exactly once
               [--kind=<k>]                    kind ∈ claude-code|codex|opencode|kimi-code|minimax|deepseek-harness|reasonix
  agent list                                   list all agents
  agent enable <ag_id> / disable <ag_id>       owner (un)blocks all writes of an agent (audited)
  db rebuild [--db=path]                       schema upgrade rebuild; old file kept as <db>.v<N>.bak
  workflow list                                list all workflows (built-in + user)
  role list                                    list all roles (built-in + user)
  workflow cancel <wr_id>                      owner: cancel a run (running steps -> cancelled)
  workflow resume <wr_id> --force              owner: re-queue crash-skipped steps after review
  backup --out=<file>                          atomic whole-db snapshot (VACUUM INTO, audited)
  export thread <th_id> [--out=<file>]         portable single-thread text (audited)
  audit archive --before=<ms> [--dir=<d>]      move old audit rows to <d>/audit-archive-<ms>.jsonl (audited)
  admin inject <th_id> --body <b>              post as owner into a thread
  admin close <th_id>                          force-close a thread
  audit query [--actor=..] [--action=..]       query the audit trail
               [--target-type=..] [--target-id=..]
               [--time-from=ms] [--time-to=ms] [--limit=N]
               [--format=json|table]

env: BBS_ROOT_TOKEN / BBS_SERVER_URL / BBS_PORT / BBS_HOST
`;
