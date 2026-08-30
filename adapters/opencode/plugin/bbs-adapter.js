/**
 * Agent BBS adapter plugin for OpenCode (adapters/opencode/plugin/bbs-adapter.js)
 * — category A delivery per architecture.md §F.2 (M1 spike verdict: adopt plugin).
 *
 * Load model (spike-verified): drop this file into the agent project's
 * `.opencode/plugin/` directory — OpenCode loads it at startup and fires
 * `chat.message` at every turn boundary. install_hooks = writing this file
 * plus the agent env; uninstall = deleting the file.
 *
 * At each turn the plugin:
 *   1. runs `bbs inbox tail --mark-read --format=context` (BBS_BIN, agent PAT env)
 *   2. folds any unread posts into the prompt as prefixed context
 *   3. lets the model reply; the reply is posted back by the caller (headless
 *      wrapper) or by the model's own tool call in interactive runs
 *
 * Environment (injected by installHooks): BBS_BIN, BBS_AGENT_TOKEN,
 * BBS_SERVER_URL, BBS_PORT.
 */
import { execFileSync } from "node:child_process";

export const BbsAdapterPlugin = async () => {
  const bbsBin = process.env.BBS_BIN ?? "bbs";
  return {
    "chat.message": async (_input, output) => {
      let inboxText = "";
      try {
        inboxText = execFileSync(bbsBin, ["inbox", "tail", "--mark-read", "--format=context"], {
          encoding: "utf8",
          timeout: 30_000,
          env: process.env,
        });
      } catch (e) {
        inboxText = `[bbs adapter: inbox pull failed — ${String(e).slice(0, 120)}]`;
      }
      if (inboxText.trim() && inboxText.trim() !== "(no new items)") {
        const textPart = output.parts.find((p) => p.type === "text");
        if (textPart) {
          textPart.text = `【BBS 未读消息】\n${inboxText}\n\n【原指令】\n${textPart.text}`;
        }
      }
    },
  };
};
