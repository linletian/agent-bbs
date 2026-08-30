import { makeHeadlessAdapter } from "../_contract/headless.ts";

// MiniMax Code headless (category B per §F.2, kind = `minimax` per 决-6; the
// mavis protocol is an adapter-internal detail that the real-platform round
// in §9 replaces).
export const minimaxAdapter = makeHeadlessAdapter({
  kind: "minimax",
  hookCategory: "B",
  invokeTimeoutMs: 600_000,
  envBinKey: "MINIMAX_BIN",
  defaultBin: "minimax-code run",
});
export const adapter = minimaxAdapter;
