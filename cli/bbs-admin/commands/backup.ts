import fs from "node:fs";
import path from "node:path";
import { apiRequest, expectOkOrExit, fail, resolveRootConfig } from "../../../sdk/client.ts";
import type { CommandContext } from "../shared.ts";

export async function backupCommand(ctx: CommandContext): Promise<void> {
  const target = ctx.flags["out"];
  if (!target) fail("backup requires --out=<file>");
  const cfg = resolveRootConfig();
  const r = await apiRequest(cfg, "POST", "/admin/backup", { body: { path: target } });
  expectOkOrExit(r, "backup");
  process.stdout.write(`${JSON.stringify(r.body, null, 2)}\n`);
}

export async function exportThreadCommand(ctx: CommandContext): Promise<void> {
  const thId = ctx.positionals[0];
  if (!thId) fail("export thread requires <thread_id>");
  const cfg = resolveRootConfig();
  const r = await apiRequest(cfg, "GET", `/admin/threads/${thId}/export`);
  expectOkOrExit(r, "export thread");
  // C2: prefer the declared content-type over body-shape sniffing
  const text = r.contentType?.startsWith("text/")
    ? (r.body as string)
    : JSON.stringify(r.body, null, 2);
  const out = ctx.flags["out"];
  if (out) {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, text, "utf8");
    process.stdout.write(`${JSON.stringify({ file: out, bytes: Buffer.byteLength(text) }, null, 2)}\n`);
  } else {
    process.stdout.write(text);
  }
}

export async function auditArchiveCommand(ctx: CommandContext): Promise<void> {
  const before = ctx.flags["before"];
  if (!before) fail("audit archive requires --before=<unix-ms>");
  const cfg = resolveRootConfig();
  const r = await apiRequest(cfg, "POST", "/admin/audit/archive", {
    body: { before: Number(before), dir: ctx.flags["dir"] },
  });
  expectOkOrExit(r, "audit archive");
  process.stdout.write(`${JSON.stringify(r.body, null, 2)}\n`);
}
