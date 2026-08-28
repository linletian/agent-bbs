import { apiRequest, expectOkOrExit, fail } from "../../../sdk/client.ts";
import { printResult, type CommandContext } from "../shared.ts";

export async function threadCommand(ctx: CommandContext): Promise<void> {
  const { positionals, flags, cfg, format } = ctx;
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
}
