import { apiRequest, expectOkOrExit, fail } from "../../../sdk/client.ts";
import { printResult, type CommandContext } from "../shared.ts";

export async function workflowCommand(ctx: CommandContext): Promise<void> {
  const { positionals, flags, cfg, format } = ctx;
  const action = positionals[0];

  if (action === "attach") {
    const thId = positionals[1];
    const wfId = flags["workflow"];
    if (!thId || !wfId) fail("workflow attach requires <thread_id> and --workflow=<wf_id>");
    const r = await apiRequest(cfg, "POST", `/threads/${thId}/workflow`, {
      body: { workflow_id: wfId },
    });
    expectOkOrExit(r, "workflow attach");
    printResult(r.body, format);
    return;
  }
  if (action === "run") {
    const wfId = positionals[1];
    const thId = flags["thread"];
    const key = flags["idempotency-key"];
    if (!wfId || !thId || !key) {
      fail("workflow run requires <wf_id> --thread=<th_id> --idempotency-key=<key>");
    }
    const r = await apiRequest(cfg, "POST", `/workflows/${wfId}/runs`, {
      body: { thread_id: thId, idempotency_key: key },
    });
    expectOkOrExit(r, "workflow run");
    printResult(r.body, format);
    return;
  }
  fail(`unknown action '${action}' for 'workflow'`);
}
