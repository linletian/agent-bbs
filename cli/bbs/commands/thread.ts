import { apiRequest, expectOkOrExit, fail } from "../../../sdk/client.ts";
import { printResult, type CommandContext } from "../shared.ts";

export async function threadCommand(ctx: CommandContext): Promise<void> {
  const { positionals, flags, cfg, format } = ctx;
  const action = positionals[0];
  const thId = positionals[1];

  if (action === "create") {
    const title = flags["title"];
    const body = flags["body"];
    if (!title || !body) fail("thread create requires --title and --body");
    const payload: Record<string, unknown> = { title, body };
    if (flags["schema"] !== undefined) {
      payload["schema_json"] = flags["schema"] === "null" ? null : flags["schema"];
    }
    if (flags["workflow"] !== undefined) payload["workflow_id"] = flags["workflow"];
    const r = await apiRequest(cfg, "POST", "/threads", { body: payload });
    expectOkOrExit(r, "thread create");
    printResult(r.body, format);
    return;
  }
  if (action === "show") {
    if (!thId) fail("thread show requires <thread_id>");
    const r = await apiRequest(cfg, "GET", `/threads/${thId}`, {
      query: { since: flags["since"] },
    });
    expectOkOrExit(r, "thread show");
    printResult(r.body, format);
    return;
  }
  if (action === "tail") {
    if (!thId) fail("thread tail requires <thread_id>");
    const since = flags["since"] ?? "0";
    const r = await apiRequest(cfg, "GET", `/threads/${thId}/posts`, {
      query: { since },
    });
    expectOkOrExit(r, "thread tail");
    printResult(r.body, format);
    return;
  }
  if (action === "subscribe" || action === "unsubscribe") {
    if (!thId) fail(`thread ${action} requires <thread_id>`);
    const r = await apiRequest(cfg, action === "subscribe" ? "POST" : "DELETE", `/threads/${thId}/subscribe`);
    expectOkOrExit(r, `thread ${action}`);
    printResult(r.body, format);
    return;
  }
  if (action === "lock" || action === "unlock") {
    if (!thId) fail(`thread ${action} requires <thread_id>`);
    const r = await apiRequest(cfg, "POST", `/threads/${thId}/${action}`);
    expectOkOrExit(r, `thread ${action}`);
    printResult(r.body, format);
    return;
  }
  if (action === "delete") {
    if (!thId) fail("thread delete requires <thread_id>");
    const r = await apiRequest(cfg, "DELETE", `/threads/${thId}`);
    expectOkOrExit(r, "thread delete");
    printResult(r.body, format);
    return;
  }
  if (action === "ban" || action === "unban") {
    if (!thId) fail(`thread ${action} requires <thread_id>`);
    const target = flags["agent"];
    if (!target) fail(`thread ${action} requires --agent=<ag_id>`);
    const r = await apiRequest(cfg, "POST", `/threads/${thId}/${action}`, {
      body: { agent_id: target },
    });
    expectOkOrExit(r, `thread ${action}`);
    printResult(r.body, format);
    return;
  }
  if (action === "update") {
    if (!thId) fail("thread update requires <thread_id>");
    const payload: Record<string, unknown> = {};
    if (flags["title"] !== undefined) payload["title"] = flags["title"];
    if (flags["schema"] !== undefined) {
      payload["schema_json"] = flags["schema"] === "null" ? null : flags["schema"];
    }
    if (Object.keys(payload).length === 0) {
      fail("thread update requires --title and/or --schema");
    }
    const r = await apiRequest(cfg, "PATCH", `/threads/${thId}`, { body: payload });
    expectOkOrExit(r, "thread update");
    printResult(r.body, format);
    return;
  }
  fail(`unknown action '${action}' for 'thread'`);
}
