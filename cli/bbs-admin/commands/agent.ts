import { apiRequest, expectOkOrExit, fail, resolveRootConfig } from "../../../sdk/client.ts";
import type { CommandContext } from "../shared.ts";

export async function agentIssueCommand(ctx: CommandContext): Promise<void> {
  const name = ctx.flags["name"] ?? ctx.flags["display-name"];
  if (!name) fail("agent issue requires --name");
  const cfg = resolveRootConfig();
  const scopes = ctx.flags["scopes"] ?? "thread:read,thread:create,thread:write";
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
