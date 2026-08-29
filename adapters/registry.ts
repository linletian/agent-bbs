import type { AgentRow } from "../server/auth.ts";

// Adapter Service Definition (architecture.md §F.1) — the 链路 B seam.
// v1.0 scope: the engine consumes `invoke` + `cancel`; install_hooks /
// compose_prompt / wrap_startup / eligibility land per-kind in M5.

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
}

export class AdapterUnavailableError extends Error {
  readonly kind: string;
  constructor(kind: string) {
    super(
      `no adapter registered for kind '${kind}' — real adapters land in M5; ` +
        `start the server with BBS_ADAPTER_MOCK=1 for the deterministic mock`,
    );
    this.kind = kind;
  }
}

const MOCK_DELAY_MS = Number(process.env.BBS_MOCK_DELAY_MS ?? 50);

/**
 * Deterministic mock adapter: stands in for every kind while real adapters
 * are absent (M3 engine verification; M5 replaces per-kind).
 * invoke delays are abortable via cancel() so the engine's cancel path (F1)
 * is exercisable in tests: cancel(mid-invoke) resolves invoke with a thrown
 * AbortError instead of waiting out the delay.
 */
const inFlight = new Map<string, AbortController>();

export const mockAdapter: Adapter = {
  kind: "*",
  hookCategory: "A",
  invokeTimeoutMs: 60_000,
  async invoke(agent, prompt, ctx) {
    const ac = new AbortController();
    inFlight.set(agent.id, ac);
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, MOCK_DELAY_MS);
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

export function resolveAdapter(kind: string): Adapter {
  if (process.env.BBS_ADAPTER_MOCK === "1") return mockAdapter;
  throw new AdapterUnavailableError(kind);
}
