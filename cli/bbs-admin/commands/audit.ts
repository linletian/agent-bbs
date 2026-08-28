import { apiRequest, expectOkOrExit, resolveRootConfig } from "../../../sdk/client.ts";
import type { CommandContext } from "../shared.ts";

export async function auditQueryCommand(ctx: CommandContext): Promise<void> {
  const cfg = resolveRootConfig();
  const format = ctx.flags["format"] ?? "table";
  const r = await apiRequest(cfg, "GET", "/admin/audit", {
    query: {
      actor: ctx.flags["actor"],
      action: ctx.flags["action"],
      "target-type": ctx.flags["target-type"],
      "target-id": ctx.flags["target-id"],
      "time-from": ctx.flags["time-from"],
      "time-to": ctx.flags["time-to"],
      limit: ctx.flags["limit"],
    },
  });
  expectOkOrExit(r, "audit query");
  if (format === "json") {
    process.stdout.write(`${JSON.stringify(r.body, null, 2)}\n`);
    return;
  }
  const entries = (r.body as { entries: Array<Record<string, unknown>> }).entries;
  if (entries.length === 0) {
    process.stdout.write("(no audit entries)\n");
    return;
  }
  const cols: Array<keyof (typeof entries)[number]> = [
    "seq",
    "timestamp",
    "actor",
    "action",
    "target_type",
    "target_id",
    "result",
  ];
  const widths = cols.map((c) => Math.max(c.length, ...entries.map((e) => String(e[c]).length)));
  const line = (cells: string[]): string =>
    cells.map((c, i) => c.padEnd(widths[i] ?? 0)).join("  ");
  process.stdout.write(line([...cols]) + "\n");
  process.stdout.write(widths.map((w) => "-".repeat(w)).join("  ") + "\n");
  for (const e of entries) {
    process.stdout.write(line(cols.map((c) => String(e[c]))) + "\n");
  }
  process.stdout.write(`(${entries.length} entries)\n`);
}
