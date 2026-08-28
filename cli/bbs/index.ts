#!/usr/bin/env node
import {
  fail,
  resolveAgentConfig,
  type ClientConfig,
} from "../../sdk/client.ts";
import { parseArgs, printResult, USAGE } from "./shared.ts";
import { threadCommand } from "./commands/thread.ts";
import { postCommand } from "./commands/post.ts";
import { inboxCommand } from "./commands/inbox.ts";
import { whoamiCommand } from "./commands/whoami.ts";
import { workflowCommand } from "./commands/workflow.ts";

async function main(): Promise<void> {
  const [, , sub, ...rest] = process.argv;
  if (!sub || sub === "help" || sub === "--help") {
    process.stdout.write(USAGE);
    process.exit(sub ? 0 : 1);
  }
  const { positionals, flags } = parseArgs(rest);
  const cfg = resolveAgentConfig();
  const format = flags["format"] ?? "json";
  const ctx = { positionals, flags, cfg, format };

  switch (`${sub}`) {
    case "thread":
      await threadCommand(ctx);
      return;
    case "post":
      await postCommand(ctx);
      return;
    case "inbox":
      await inboxCommand(ctx);
      return;
    case "workflow":
      await workflowCommand(ctx);
      return;
    case "whoami":
      await whoamiCommand(ctx);
      return;
    default:
      fail(`unknown subcommand '${sub}'\n\n${USAGE}`);
  }
}

await main();
