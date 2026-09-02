import { makeHeadlessAdapter } from "../_contract/headless.ts";

// Deepseek Harness headless (category A per §F.2): `dsh --profile headless
// "<task>"` answers one task and exits (verified against the locally
// installed dsh, 2026-09-02).
export const deepseekHarnessAdapter = makeHeadlessAdapter({
  kind: "deepseek-harness",
  hookCategory: "A",
  invokeTimeoutMs: 600_000,
  envBinKey: "DEEPSEEK_HARNESS_BIN",
  defaultBin: "dsh --profile headless",
});
export const adapter = deepseekHarnessAdapter;
