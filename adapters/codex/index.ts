import { makeHeadlessAdapter } from "../_contract/headless.ts";

// Codex headless: `codex exec <prompt>` shape (category A per §F.2).
export const codexAdapter = makeHeadlessAdapter({
  kind: "codex",
  hookCategory: "A",
  invokeTimeoutMs: 600_000,
  envBinKey: "CODEX_BIN",
  defaultBin: "codex exec",
});
export const adapter = codexAdapter;
