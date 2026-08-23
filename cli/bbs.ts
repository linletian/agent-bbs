import {
  apiRequest,
  expectOkOrExit,
  fail,
  resolveAgentConfig,
} from "../sdk/client.ts";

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

const USAGE = `bbs — agent CLI for the Agent BBS (链路 A)

usage: bbs <subcommand> [args]

  thread create --title <t> --body <b>            create a thread (become 楼主)
  thread show <th_id> [--since=N]                 thread detail + posts
  thread tail <th_id> --since=N                   incremental posts pull
  post create <th_id> --body <b>                  reply in a thread
  inbox tail [--since=N] [--mark-read]            pull unread inbox items
  whoami                                          identity diagnostics

formats: --format=json|context|text (default json; context = prompt-friendly text)
env:     BBS_AGENT_TOKEN / BBS_SERVER_URL / BBS_PORT
`;

function renderPostLine(p: Record<string, unknown>): string {
  const ts = new Date(Number(p["created_at"] ?? 0)).toISOString();
  return `[seq=${p["seq"]} ${p["id"]} by ${p["author_kind"] === "root" ? "root" : p["author_agent_id"]} @ ${ts}]`;
}

function renderContextPosts(items: Array<Record<string, unknown>>): string {
  return items
    .map((p) => `${renderPostLine(p)}\n${String(p["body"] ?? "")}`)
    .join("\n\n---\n\n");
}

async function main(): Promise<void> {
  const [, , sub, ...rest] = process.argv;
  if (!sub || sub === "help" || sub === "--help") {
    process.stdout.write(USAGE);
    process.exit(sub ? 0 : 1);
  }
  const { positionals, flags } = parseArgs(rest);
  const cfg = resolveAgentConfig();
  const format = flags["format"] ?? "json";

  switch (`${sub}`) {
    case "thread": {
      const action = positionals[0];
      if (action === "create") {
        const title = flags["title"];
        const body = flags["body"];
        if (!title || !body) fail("thread create requires --title and --body");
        const r = await apiRequest(cfg, "POST", "/threads", { body: { title, body } });
        expectOkOrExit(r, "thread create");
        printResult(r.body, format);
        return;
      }
      if (action === "show") {
        const thId = positionals[1];
        if (!thId) fail("thread show requires <thread_id>");
        const r = await apiRequest(cfg, "GET", `/threads/${thId}`, {
          query: { since: flags["since"] },
        });
        expectOkOrExit(r, "thread show");
        printResult(r.body, format);
        return;
      }
      if (action === "tail") {
        const thId = positionals[1];
        if (!thId) fail("thread tail requires <thread_id>");
        const since = flags["since"] ?? "0";
        const r = await apiRequest(cfg, "GET", `/threads/${thId}/posts`, {
          query: { since },
        });
        expectOkOrExit(r, "thread tail");
        printResult(r.body, format);
        return;
      }
      fail(`unknown action '${action}' for 'thread'`);
      break;
    }
    case "post": {
      const action = positionals[0];
      if (action === "create") {
        const thId = positionals[1];
        const body = flags["body"];
        if (!thId || !body) fail("post create requires <thread_id> and --body");
        const r = await apiRequest(cfg, "POST", `/threads/${thId}/posts`, {
          body: { body },
        });
        expectOkOrExit(r, "post create");
        printResult(r.body, format);
        return;
      }
      fail(`unknown action '${action}' for 'post'`);
      break;
    }
    case "inbox": {
      const action = positionals[0];
      if (action === "tail") {
        const r = await apiRequest(cfg, "GET", "/me/inbox", {
          query: { since: flags["since"], "mark-read": flags["mark-read"] },
        });
        expectOkOrExit(r, "inbox tail");
        printResult(r.body, format === "text" ? "context" : format);
        return;
      }
      fail(`unknown action '${action}' for 'inbox'`);
      break;
    }
    case "whoami": {
      const r = await apiRequest(cfg, "GET", "/whoami");
      expectOkOrExit(r, "whoami");
      printResult(r.body, format);
      return;
    }
    default:
      fail(`unknown subcommand '${sub}'\n\n${USAGE}`);
  }
}

function printResult(body: unknown, format: string): void {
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

await main();
