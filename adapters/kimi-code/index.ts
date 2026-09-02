import { makeHeadlessAdapter } from "../_contract/headless.ts";

// Kimi Code headless (category B per §F.2: hook 弱/无 — wrap_startup only pulls
// inbox at startup; owner re-pulls via `bbs-admin agent restart`).
// `kimi -p <prompt>` = one-shot non-interactive run (verified against the
// locally installed kimi-code CLI, 2026-09-02).
export const kimiCodeAdapter = makeHeadlessAdapter({
  kind: "kimi-code",
  hookCategory: "B",
  invokeTimeoutMs: 600_000,
  envBinKey: "KIMI_CODE_BIN",
  defaultBin: "kimi -p",
});
export const adapter = kimiCodeAdapter;
