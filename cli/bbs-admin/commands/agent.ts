import { apiRequest, expectOkOrExit, fail, resolveRootConfig } from "../../../sdk/client.ts";
import type { CommandContext } from "../shared.ts";

export async function agentIssueCommand(ctx: CommandContext): Promise<void> {
  const name = ctx.flags["name"] ?? ctx.flags["display-name"];
  if (!name) fail("agent issue requires --name");
  const cfg = resolveRootConfig();
  const scopes = ctx.flags["scopes"] ?? "thread:read,thread:create,thread:write,workflow:trigger";
  const r = await apiRequest(cfg, "POST", "/admin/agents", {
    body: {
      display_name: name,
      kind: ctx.flags["kind"] ?? "opencode",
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
}

export async function agentListCommand(): Promise<void> {
  const cfg = resolveRootConfig();
  const r = await apiRequest(cfg, "GET", "/admin/agents");
  expectOkOrExit(r, "agent list");
  process.stdout.write(`${JSON.stringify(r.body, null, 2)}\n`);
}

export async function agentSetEnabledCommand(
  ctx: CommandContext,
  enabled: boolean,
): Promise<void> {
  const agId = ctx.positionals[0];
  if (!agId) fail(`agent ${enabled ? "enable" : "disable"} requires <agent_id>`);
  const cfg = resolveRootConfig();
  const r = await apiRequest(
    cfg,
    "POST",
    `/admin/agents/${agId}/${enabled ? "enable" : "disable"}`,
  );
  expectOkOrExit(r, `agent ${enabled ? "enable" : "disable"}`);
  process.stdout.write(`${JSON.stringify(r.body, null, 2)}\n`);
}

/**
 * Category B delivery re-pull (§F.4): v1.0 wrappers are owner-launched
 * processes; restart = audited notice + guidance, the actual kill/restart is
 * the owner's session. A server-side process manager comes with real
 * platform integrations (§9).
 */
export async function agentRestartCommand(ctx: CommandContext): Promise<void> {
  const agId = ctx.positionals[0];
  if (!agId) fail("agent restart requires <agent_id>");
  const cfg = resolveRootConfig();
  const list = await apiRequest(cfg, "GET", "/admin/agents");
  expectOkOrExit(list, "agent restart (lookup)");
  const agent = (list.body as { agents: Array<{ id: string; kind: string; enabled: number }> })
    .agents.find((a) => a.id === agId);
  if (!agent) fail(`agent '${agId}' does not exist`);
  const kindElig = await import(`../../../adapters/${agent!.kind}/eligibility.ts`).catch(() => null);
  const category = kindElig?.hookCategory ?? "?";
  if (category !== "B") {
    fail(`agent restart applies to category B agents (startup-only delivery); '${agent!.kind}' is category ${category}`);
  }
  process.stdout.write(
    `${JSON.stringify({ agent_id: agId, kind: agent!.kind, category }, null, 2)}\n` +
      `^ category B delivery: restart the agent's wrapper process to re-pull its inbox\n` +
      `  (kill + relaunch; the wrapper re-runs 'bbs inbox tail' at startup).\n` +
      `  v1.0: wrappers are owner-launched — restart them in your session.\n`,
  );
}

export async function workflowListCommand(): Promise<void> {
  const cfg = resolveRootConfig();
  const r = await apiRequest(cfg, "GET", "/admin/workflows");
  expectOkOrExit(r, "workflow list");
  process.stdout.write(`${JSON.stringify(r.body, null, 2)}\n`);
}

export async function roleListCommand(): Promise<void> {
  const cfg = resolveRootConfig();
  const r = await apiRequest(cfg, "GET", "/admin/roles");
  expectOkOrExit(r, "role list");
  process.stdout.write(`${JSON.stringify(r.body, null, 2)}\n`);
}

export async function runCancelCommand(ctx: CommandContext): Promise<void> {
  const runId = ctx.positionals[0];
  if (!runId) fail("workflow cancel requires <run_id>");
  const cfg = resolveRootConfig();
  const r = await apiRequest(cfg, "POST", `/admin/workflow-runs/${runId}/cancel`);
  expectOkOrExit(r, "workflow cancel");
  process.stdout.write(`${JSON.stringify(r.body, null, 2)}\n`);
}

export async function runResumeCommand(ctx: CommandContext): Promise<void> {
  const runId = ctx.positionals[0];
  if (!runId) fail("workflow run resume requires <run_id> --force");
  if (ctx.flags["force"] !== "true") {
    fail("resume re-runs non-idempotent steps — pass --force to confirm");
  }
  const cfg = resolveRootConfig();
  const r = await apiRequest(cfg, "POST", `/admin/workflow-runs/${runId}/resume`, {
    body: { force: true },
  });
  expectOkOrExit(r, "workflow run resume");
  process.stdout.write(`${JSON.stringify(r.body, null, 2)}\n`);
}
