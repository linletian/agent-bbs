import { spawn } from "node:child_process";
import type { Adapter, InvokeContext, InvokeResult } from "../registry.ts";
import type { AgentRow } from "../../server/auth.ts";

// Shared headless-CLI adapter scaffolding (M5): every v1.0 adapter drives its
// agent's native CLI headlessly (`<cmd> run <prompt>` shape, matching the
// opencode wrapper proven in the MVP). Per-kind behavior differs via env:
//   <KIND>_BIN       command line to run, e.g. "claude --model sonnet" or a
//                    mock-agent fixture for contract tests (split on whitespace)
//   INVOKE_TIMEOUT_MS per-adapter default, see each adapter module
// Mock-level acceptance (决-5): real platform round-trips are a post-v1.0
// smoke checklist item; the contract suite drives these against fixtures.

export interface HeadlessConfig {
  kind: string;
  hookCategory: "A" | "B" | "C";
  invokeTimeoutMs: number;
  envBinKey: string;
  defaultBin: string;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Keep both ends of long stderr — startup failures put the cause at the head. */
export function stderrSample(stderr: string): string {
  if (stderr.length <= 500) return stderr;
  return `${stderr.slice(0, 250)}\n…[snip]…\n${stderr.slice(-250)}`;
}

export function splitCommand(raw: string): { bin: string; args: string[] } {
  const parts = raw.trim().split(/\s+/).filter(Boolean);
  return { bin: parts[0] ?? "", args: parts.slice(1) };
}

export function execCapture(bin: string, args: string[], timeoutMs: number): Promise<ExecResult> {
  return new Promise((resolve) => {
    // stdin must not hang open — some CLIs wait for EOF even with argv prompts
    const child = spawn(bin, args, { env: childEnv(), stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (c: Buffer) => {
      stdout += c.toString();
    });
    child.stderr.on("data", (c: Buffer) => {
      stderr += c.toString();
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: timedOut ? 124 : (code ?? -1), stdout, stderr });
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: stderr + `\nspawn failed: ${bin}` });
    });
  });
}

const inFlight = new Map<string, AbortController>();

/** env whitelist for agent subprocesses (评审 C2): PATH/HOME/locales plus
 * explicit BBS_* injections — the owner's shell env (tokens, db paths) never
 * leaks into agent processes. */
function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const keep = ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "SHELL", "USER", "LOGNAME"];
  const env: Record<string, string> = {};
  for (const k of keep) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  for (const [k, v] of Object.entries({ ...extra, ...bbsEnv })) {
    if (v !== undefined) env[k] = v;
  }
  return env;
}

/** BBS_* variables the agent runtime needs (injected by the wrapper/launcher). */
const bbsEnv: Record<string, string> = (() => {
  const keys = ["BBS_AGENT_TOKEN", "BBS_SERVER_URL", "BBS_PORT", "BBS_BIN"];
  const out: Record<string, string> = {};
  for (const k of keys) {
    const v = process.env[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
})();

export function makeHeadlessAdapter(cfg: HeadlessConfig): Adapter {
  const base: Adapter = {
    kind: cfg.kind,
    hookCategory: cfg.hookCategory,
    invokeTimeoutMs: cfg.invokeTimeoutMs,
    async invoke(agent: AgentRow, prompt: string, _ctx: InvokeContext): Promise<InvokeResult> {
      const raw = process.env[cfg.envBinKey] ?? cfg.defaultBin;
      const { bin, args } = splitCommand(raw);
      const ac = new AbortController();
      inFlight.set(agent.id, ac);
      try {
        const r = await execCapture(bin, [...args, prompt], cfg.invokeTimeoutMs);
        ac.signal.throwIfAborted();
        if (r.code === 124) {
          throw new Error(`${cfg.kind} invoke timed out after ${cfg.invokeTimeoutMs}ms`);
        }
        if (r.code !== 0) {
          throw new Error(`${cfg.kind} invoke failed rc=${r.code}: ${stderrSample(r.stderr)}`);
        }
        const text = r.stdout.trim();
        if (!text) throw new Error(`${cfg.kind} invoke produced empty output`);
        return { text };
      } finally {
        inFlight.delete(agent.id);
      }
    },
    cancel(agentId) {
      inFlight.get(agentId)?.abort();
      inFlight.delete(agentId);
    },
  };

  // §F.1 category methods — produced by hookCategory so every adapter object
  // carries its full declared surface (评审 A1/A2/A3):
  if (cfg.hookCategory === "A") {
    // install_hooks: write a turn-boundary hook config + an env fragment into
    // the agent project dir. The generic form writes a shell env file the
    // agent's hook scaffolding sources; opencode overrides with its plugin.
    base.installHooks = async (agentDir: string, env: Record<string, string>): Promise<void> => {
      const fs = await import("node:fs");
      const path = await import("node:path");
      const hookDir = path.join(agentDir, ".bbs");
      fs.mkdirSync(hookDir, { recursive: true });
      const envLines = Object.entries({ ...env, ...bbsEnv })
        .map(([k, v]) => `export ${k}=${JSON.stringify(v)}`)
        .join("\n");
      fs.writeFileSync(path.join(hookDir, "env.sh"), envLines + "\n", "utf8");
      fs.writeFileSync(
        path.join(hookDir, "hook.json"),
        JSON.stringify({ kind: cfg.kind, category: "A", turn_boundary: "bbs inbox tail --mark-read --format=context" }, null, 2),
        "utf8",
      );
    };
  }
  if (cfg.hookCategory === "B") {
    // wrap_startup: wrap the launch command so the wrapper sources the BBS env
    // and pulls the inbox once before the agent starts (§F.2 category B —
    // startup-only delivery; re-pull via `bbs-admin agent restart`).
    base.wrapStartup = (args: string[]): string[] => {
      return ["sh", "-c", `bbs inbox tail --mark-read --format=context >/dev/null 2>&1 || true; exec "$@"`, "--", ...args];
    };
  }
  if (cfg.hookCategory === "C") {
    // compose_prompt: fold the inbox context into the dispatch prompt at
    // invocation time (§F.2 category C — API-only, no runtime hooks).
    base.composePrompt = (basePrompt: string, inboxText: string): string => {
      if (!inboxText.trim() || inboxText.trim() === "(no new items)") return basePrompt;
      return `【BBS 未读消息】\n${inboxText}\n\n【原指令】\n${basePrompt}`;
    };
  }
  return base;
}
