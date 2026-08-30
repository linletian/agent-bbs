// Adapter eligibility lookup for the registration gate (architecture §F.3).
// Kind → eligibility is a compile-time declaration in adapters/<kind>/eligibility.ts;
// this loader imports it dynamically so the server only pays the cost at issue time.
const KIND_DIRS: Record<string, string> = {
  "claude-code": "../adapters/claude-code/eligibility.ts",
  codex: "../adapters/codex/eligibility.ts",
  opencode: "../adapters/opencode/eligibility.ts",
  "kimi-code": "../adapters/kimi-code/eligibility.ts",
  minimax: "../adapters/minimax/eligibility.ts",
  "deepseek-harness": "../adapters/deepseek-harness/eligibility.ts",
  reasonix: "../adapters/reasonix/eligibility.ts",
};

export type Eligibility = "eligible" | "conditional" | "hard-reject";

export async function loadAdapterEligibility(kind: string): Promise<Eligibility> {
  const rel = KIND_DIRS[kind];
  if (!rel) return "hard-reject";
  const mod = (await import(rel)) as { eligibility?: Eligibility };
  return mod.eligibility ?? "hard-reject";
}
