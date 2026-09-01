import type { AgentRow } from "../server/auth.ts";
import { claudeCodeAdapter } from "./claude-code/index.ts";
import { codexAdapter } from "./codex/index.ts";
import { opencodeAdapter } from "./opencode/index.ts";
import { kimiCodeAdapter } from "./kimi-code/index.ts";
import { minimaxAdapter } from "./minimax/index.ts";
import { deepseekHarnessAdapter } from "./deepseek-harness/index.ts";
import { reasonixAdapter } from "./reasonix/index.ts";

// Adapter Service Definition (architecture.md §F.1) — the 链路 B seam.
// Per-kind registry (M5): each adapters/<kind>/ registers one implementation;
// `BBS_ADAPTER_MOCK=1` keeps the deterministic mock as a test-only fallback.

export interface InvokeContext {
  threadId: string;
  runId: string;
  stepId: string;
  roleId: string | null;
}

export interface InvokeResult {
  text: string;
}

export interface Adapter {
  kind: string;
  hookCategory: "A" | "B" | "C";
  invokeTimeoutMs: number;
  invoke(agent: AgentRow, prompt: string, ctx: InvokeContext): Promise<InvokeResult>;
  /** Best-effort abort of an in-flight invoke (§S cancel path). */
  cancel(agentId: string): void;
  /** Category A: write the hook/plugin config into the agent's project dir. */
  installHooks?(agentDir: string, env: Record<string, string>): Promise<void>;
  /** Category B: wrap the agent's startup command so it pulls inbox once. */
  wrapStartup?(args: string[]): string[];
  /** Category C: fold the inbox context into the dispatch prompt. */
  composePrompt?(basePrompt: string, inboxText: string): string;
}

export class AdapterUnavailableError extends Error {
  readonly kind: string;
  constructor(kind: string) {
    super(`no adapter registered for kind '${kind}'`);
    this.kind = kind;
  }
}

const registry = new Map<string, Adapter>();
for (const a of [
  claudeCodeAdapter,
  codexAdapter,
  opencodeAdapter,
  kimiCodeAdapter,
  minimaxAdapter,
  deepseekHarnessAdapter,
  reasonixAdapter,
]) {
  registry.set(a.kind, a);
}

export function registeredKinds(): string[] {
  return [...registry.keys()];
}

/**
 * Deterministic mock adapter: stands in for every kind in engine tests.
 * Delay is abortable via cancel() so the engine's cancel path stays testable.
 * The delay is read per-invoke so scripts can throttle the mock mid-run
 * without restarting the server.
 */
export const mockAdapter: Adapter = {
  kind: "*",
  hookCategory: "A",
  invokeTimeoutMs: 60_000,
  async invoke(agent, prompt, ctx) {
    // clamp the scripted delay under the mock's own timeout so an inflated
    // BBS_MOCK_DELAY_MS can never outlive the invoke's cancellation window
    // (评审 #3): mock must always finish inside invokeTimeoutMs.
    const delayMs = Math.min(Number(process.env.BBS_MOCK_DELAY_MS ?? 50), this.invokeTimeoutMs * 0.8);
    const ac = new AbortController();
    inFlight.set(agent.id, ac);
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, delayMs);
        ac.signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(new Error(`mock invoke aborted for agent ${agent.id}`));
          },
          { once: true },
        );
      });
      if (process.env.BBS_MOCK_FAIL_ROLE && ctx.roleId?.includes(process.env.BBS_MOCK_FAIL_ROLE)) {
        throw new Error(`mock forced failure for role ${ctx.roleId}`);
      }
      const marker = ctx.roleId ?? "write_post";
      return { text: `[mock:${marker} by ${agent.id}] 已审阅并回应（run ${ctx.runId} step ${ctx.stepId}）。` };
    } finally {
      inFlight.delete(agent.id);
    }
  },
  cancel(agentId) {
    inFlight.get(agentId)?.abort();
    inFlight.delete(agentId);
  },
};

const inFlight = new Map<string, AbortController>();

export function resolveAdapter(kind: string): Adapter {
  // explicit test flag wins so engine tests stay deterministic regardless of
  // whether a real adapter binary exists on the machine
  if (process.env.BBS_ADAPTER_MOCK === "1") return mockAdapter;
  const a = registry.get(kind);
  if (a) return a;
  throw new AdapterUnavailableError(kind);
}
