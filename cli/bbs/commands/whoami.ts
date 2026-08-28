import { apiRequest, expectOkOrExit } from "../../../sdk/client.ts";
import { printResult, type CommandContext } from "../shared.ts";

export async function whoamiCommand(ctx: CommandContext): Promise<void> {
  const r = await apiRequest(ctx.cfg, "GET", "/whoami");
  expectOkOrExit(r, "whoami");
  printResult(r.body, ctx.format);
}
