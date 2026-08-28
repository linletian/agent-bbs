import { apiRequest, expectOkOrExit, fail } from "../../../sdk/client.ts";
import { printResult, type CommandContext } from "../shared.ts";

export async function inboxCommand(ctx: CommandContext): Promise<void> {
  const { flags, cfg, format } = ctx;
  const action = ctx.positionals[0];
  if (action === "tail") {
    const r = await apiRequest(cfg, "GET", "/me/inbox", {
      query: { since: flags["since"], "mark-read": flags["mark-read"] },
    });
    expectOkOrExit(r, "inbox tail");
    printResult(r.body, format === "text" ? "context" : format);
    return;
  }
  fail(`unknown action '${action}' for 'inbox'`);
}
