import { makeHeadlessAdapter } from "../_contract/headless.ts";

// Deepseek Harness headless (category A per §F.2); default command is a
// placeholder — real deployments set DEEPSEEK_HARNESS_BIN.
export const deepseekHarnessAdapter = makeHeadlessAdapter({
  kind: "deepseek-harness",
  hookCategory: "A",
  invokeTimeoutMs: 600_000,
  envBinKey: "DEEPSEEK_HARNESS_BIN",
  defaultBin: "dsh run",
});
export const adapter = deepseekHarnessAdapter;
