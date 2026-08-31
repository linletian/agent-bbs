import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeHeadlessAdapter } from "../_contract/headless.ts";

// OpenCode adapter (M5, 决-4): official plugin form (category A) per the M1
// spike verdict — `chat.message` hook fires at turn boundaries, injected
// context reaches the model verbatim, install/uninstall is file-add/remove.
// The MVP wrapper (adapters/opencode/wrapper.ts, P0-fixed) stays as the
// conditional fallback path for environments where plugins are unavailable.

const here = path.dirname(fileURLToPath(import.meta.url));

export const opencodeAdapter = makeHeadlessAdapter({
  kind: "opencode",
  hookCategory: "A",
  invokeTimeoutMs: 600_000,
  envBinKey: "OPENCODE_BIN",
  defaultBin: "opencode run --print-logs --model opencode/mimo-v2.5-free",
});

/** install_hooks (§F.1): write the plugin file + env fragment into the agent
 * dir — the generic headless installHooks is overridden by the spike-verified
 * plugin form (评审 A3: the method lives ON the adapter object). */
opencodeAdapter.installHooks = async (agentDir: string, env: Record<string, string>): Promise<void> => {
  const pluginDir = path.join(agentDir, ".opencode", "plugin");
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.copyFileSync(path.join(here, "plugin", "bbs-adapter.js"), path.join(pluginDir, "bbs-adapter.js"));
  const envLines = Object.entries(env)
    .map(([k, v]) => `export ${k}=${JSON.stringify(v)}`)
    .join("\n");
  fs.writeFileSync(path.join(agentDir, ".opencode", "bbs-env.sh"), envLines + "\n", "utf8");
};

/** uninstall: remove both files (spike: load is file-presence based). */
export function uninstallHooks(agentDir: string): void {
  for (const rel of [".opencode/plugin/bbs-adapter.js", ".opencode/bbs-env.sh"]) {
    const f = path.join(agentDir, rel);
    if (fs.existsSync(f)) fs.rmSync(f);
  }
}
export const adapter = opencodeAdapter;
