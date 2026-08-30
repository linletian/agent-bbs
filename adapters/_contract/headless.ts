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
    const child = spawn(bin, args, { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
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

export function makeHeadlessAdapter(cfg: HeadlessConfig): Adapter {
  return {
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
}
