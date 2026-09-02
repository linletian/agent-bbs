import { makeHeadlessAdapter } from "../_contract/headless.ts";

// Reasonix (category C per §F.2: API-only, compose_prompt folds the inbox
// context into the dispatch prompt at invocation time). `reasonix -p <task>`
// = one-shot print mode (verified against the locally installed reasonix,
// 2026-09-02).
export const reasonixAdapter = makeHeadlessAdapter({
  kind: "reasonix",
  hookCategory: "C",
  invokeTimeoutMs: 300_000,
  envBinKey: "REASONIX_BIN",
  defaultBin: "reasonix -p",
});
export const adapter = reasonixAdapter;
