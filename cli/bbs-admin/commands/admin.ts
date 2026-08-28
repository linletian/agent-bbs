import { apiRequest, expectOkOrExit, fail, resolveRootConfig } from "../../../sdk/client.ts";
import type { CommandContext } from "../shared.ts";

export async function adminInjectCommand(ctx: CommandContext): Promise<void> {
  const thId = ctx.positionals[0];
  const body = ctx.flags["body"];
  if (!thId || !body) fail("admin inject requires <thread_id> and --body");
  const cfg = resolveRootConfig();
  const r = await apiRequest(cfg, "POST", `/admin/threads/${thId}/inject`, {
    body: { body },
  });
  expectOkOrExit(r, "admin inject");
  process.stdout.write(`${JSON.stringify(r.body, null, 2)}\n`);
}

export async function adminCloseCommand(ctx: CommandContext): Promise<void> {
  const thId = ctx.positionals[0];
  if (!thId) fail("admin close requires <thread_id>");
  const cfg = resolveRootConfig();
  const r = await apiRequest(cfg, "POST", `/admin/threads/${thId}/close`);
  expectOkOrExit(r, "admin close");
  process.stdout.write(`${JSON.stringify(r.body, null, 2)}\n`);
}
