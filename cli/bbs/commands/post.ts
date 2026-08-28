import { apiRequest, expectOkOrExit, fail } from "../../../sdk/client.ts";
import { printResult, type CommandContext } from "../shared.ts";

export async function postCommand(ctx: CommandContext): Promise<void> {
  const { positionals, flags, cfg, format } = ctx;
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
  if (action === "pin" || action === "unpin") {
    const thId = positionals[1];
    const postId = positionals[2];
    if (!thId || !postId) fail(`post ${action} requires <thread_id> <post_id>`);
    const r = await apiRequest(cfg, "POST", `/threads/${thId}/posts/${postId}/${action}`);
    expectOkOrExit(r, `post ${action}`);
    printResult(r.body, format);
    return;
  }
  fail(`unknown action '${action}' for 'post'`);
}
