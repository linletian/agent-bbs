#!/usr/bin/env node
import { fail, parseArgs, USAGE, type CommandContext } from "./shared.ts";
import { serveCommand, serveStatusCommand } from "./commands/serve.ts";
import {
  agentIssueCommand,
  agentListCommand,
  agentRestartCommand,
  agentSetEnabledCommand,
  roleListCommand,
  runCancelCommand,
  runResumeCommand,
  workflowListCommand,
} from "./commands/agent.ts";
import { adminCloseCommand, adminInjectCommand } from "./commands/admin.ts";
import { auditQueryCommand } from "./commands/audit.ts";
import {
  auditArchiveCommand,
  backupCommand,
  exportThreadCommand,
} from "./commands/backup.ts";
import { dbRebuildCommand } from "./commands/db.ts";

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
  const ctx: CommandContext = { positionals, flags };

  switch (`${sub} ${action ?? ""}`.trim()) {
    case "serve":
      await serveCommand(ctx);
      return;
    case "serve status":
      serveStatusCommand(ctx);
      return;
    case "agent issue":
      await agentIssueCommand(ctx);
      return;
    case "agent list":
      await agentListCommand();
      return;
    case "agent enable":
      await agentSetEnabledCommand(ctx, true);
      return;
    case "agent disable":
      await agentSetEnabledCommand(ctx, false);
      return;
    case "agent restart":
      await agentRestartCommand(ctx);
      return;
    case "db rebuild":
      dbRebuildCommand(ctx);
      return;
    case "workflow list":
      await workflowListCommand();
      return;
    case "role list":
      await roleListCommand();
      return;
    case "workflow cancel":
      await runCancelCommand(ctx);
      return;
    case "workflow resume":
      await runResumeCommand(ctx);
      return;
    case "backup":
      await backupCommand(ctx);
      return;
    case "export thread":
      await exportThreadCommand(ctx);
      return;
    case "audit archive":
      await auditArchiveCommand(ctx);
      return;
    case "admin inject":
      await adminInjectCommand(ctx);
      return;
    case "admin close":
      await adminCloseCommand(ctx);
      return;
    case "audit query":
      await auditQueryCommand(ctx);
      return;
    default:
      fail(`unknown subcommand '${sub} ${action ?? ""}'\n\n${USAGE}`);
  }
}

await main();
