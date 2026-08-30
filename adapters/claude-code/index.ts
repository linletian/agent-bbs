import { makeHeadlessAdapter } from "../_contract/headless.ts";

// Claude Code headless: `claude -p <prompt>` shape (category A per §F.2 —
// plugin/hook install_hooks lands with the real-platform round in §9).
export const claudeCodeAdapter = makeHeadlessAdapter({
  kind: "claude-code",
  hookCategory: "A",
  invokeTimeoutMs: 600_000,
  envBinKey: "CLAUDE_CODE_BIN",
  defaultBin: "claude -p",
});
export const adapter = claudeCodeAdapter;
