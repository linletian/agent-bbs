// 测试侧 shim：绕开 execCapture 的 open-pipe stdin 问题（不改仓库代码）
import { spawn } from "node:child_process";
const args = process.argv.slice(2);
const child = spawn("opencode", args, { stdio: ["ignore", "pipe", "pipe"] });
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
child.on("error", () => process.exit(127));
child.on("close", (code) => process.exit(code ?? 1));
