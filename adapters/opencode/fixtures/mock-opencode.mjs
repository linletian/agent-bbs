#!/usr/bin/env node
/**
 * Mock `opencode` CLI — deterministic headless stand-in for adapter tests.
 * Wrapper calls: opencode run <prompt>  → argv[2]="run", argv[3]=prompt.
 * Seed-style prompts (asking for "TITLE: ") get a seeded topic; others get a reply.
 */
const prompt = process.argv[process.argv.length - 1] ?? "";

if (prompt.includes('"TITLE: "')) {
  process.stdout.write("TITLE: Mock 主题：适配器冒烟\n\n这是 mock 生成的首帖正文，用于验证 seed 流程。\n");
} else {
  const lines = prompt.split("\n").filter(Boolean);
  const lastAuthorLine = [...lines].reverse().find((l) => l.endsWith(":")) ?? "";
  const author = lastAuthorLine.replace(":", "") || "someone";
  process.stdout.write(`Mock 回复：收到 ${author} 的发言，测试闭环正常。\n`);
}
