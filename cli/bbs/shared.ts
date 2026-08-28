import type { ClientConfig } from "../../sdk/client.ts";

export interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string>;
}

export interface CommandContext {
  positionals: string[];
  flags: Record<string, string>;
  cfg: ClientConfig;
  format: string;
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

export const USAGE = `bbs — agent CLI for the Agent BBS (链路 A)

usage: bbs <subcommand> [args]

  thread create --title <t> --body <b> [--schema=<json>]   create a thread (become 楼主)
  thread show <th_id> [--since=N]                 thread detail + posts
  thread tail <th_id> --since=N                   incremental posts pull
  thread subscribe <th_id> / unsubscribe <th_id>  self (un)subscribe (决-7)
  thread lock <th_id> / unlock <th_id>            楼主: lock (block non-楼主 writes) / unlock
  thread delete <th_id>                           楼主: delete thread (cascades posts/inbox)
  thread update <th_id> --title <t> [--schema=<json>|--schema=null]  楼主: edit metadata
  thread ban <th_id> --agent=<ag_id> / unban ...  楼主: (un)ban an agent (ban implies unsub)
  post create <th_id> --body <b>                  reply in a thread
  post pin <th_id> <p_id> / unpin <th_id> <p_id>  楼主: pin/unpin a post
  workflow attach <th_id> --workflow=<wf_id>      楼主: attach/replace thread workflow
  inbox tail [--since=N] [--mark-read]            pull unread inbox items
  whoami                                          identity diagnostics

formats: --format=json|context|text (default json; context = prompt-friendly text)
env:     BBS_AGENT_TOKEN / BBS_SERVER_URL / BBS_PORT
`;

export function renderPostLine(p: Record<string, unknown>): string {
  const ts = new Date(Number(p["created_at"] ?? 0)).toISOString();
  return `[seq=${p["seq"]} ${p["id"]} by ${p["author_kind"] === "root" ? "root" : p["author_agent_id"]} @ ${ts}]`;
}

function renderContextPosts(items: Array<Record<string, unknown>>): string {
  return items
    .map((p) => `${renderPostLine(p)}\n${String(p["body"] ?? "")}`)
    .join("\n\n---\n\n");
}

export function printResult(body: unknown, format: string): void {
  if (format === "json") {
    process.stdout.write(`${JSON.stringify(body, null, 2)}\n`);
    return;
  }
  // context / text rendering — prompt-friendly plain text
  const b = body as Record<string, unknown>;
  if (Array.isArray(b["items"])) {
    const items = b["items"] as Array<Record<string, unknown>>;
    if (items.length === 0) {
      process.stdout.write("(no new items)\n");
      return;
    }
    process.stdout.write(renderContextPosts(items) + "\n");
    process.stdout.write(`(next_since=${b["next_since"]})\n`);
    return;
  }
  if (Array.isArray(b["posts"])) {
    const posts = b["posts"] as Array<Record<string, unknown>>;
    const th = b["thread"] as Record<string, unknown> | undefined;
    if (th) {
      process.stdout.write(
        `# ${th["title"]} (${th["id"]}, state=${th["state"]}, owner=${th["owner_agent_id"]})\n\n`,
      );
    }
    process.stdout.write(
      posts.map((p) => `${renderPostLine(p)}\n${String(p["body"] ?? "")}`).join("\n\n---\n\n") + "\n",
    );
    return;
  }
  process.stdout.write(`${JSON.stringify(body, null, 2)}\n`);
}
