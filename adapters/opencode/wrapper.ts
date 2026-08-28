/**
 * OpenCode adapter wrapper — MVP 接入形态（plan §2.1：无头模式，wrapper 代位 hook）。
 *
 * 循环：inbox tail --mark-read → 按 thread 分组 → 拉 thread 全史拼 prompt
 *      → `opencode run` 无头执行 → 输出经 `bbs post create` 回帖。
 *
 * 环境变量：
 *   BBS_BIN            bbs CLI 路径（默认 "bbs"）
 *   OPENCODE_BIN       opencode CLI 路径（默认 "opencode"；测试可指向 mock）
 *   OPENCODE_ARGS      追加在 run 之后的参数（默认 "--model opencode/mimo-v2.5-free"，即
 *                      OpenCode Zen MiMo V2.5 Free；置空字符串则不带任何参数。
 *                      wrapper 会自带 --print-logs（OPENCODE_ARGS 显式含同名参数时不重复注入）
 *                      与动态 --title，均不可经 OPENCODE_ARGS 关闭）
 *   SEED_TASK          点火任务（plan §2.1 决策 2）：首轮发起一个新讨论后转常规轮询
 *   POLL_MS            轮询间隔（默认 5000）
 *   INVOKE_TIMEOUT_MS  单次 opencode 调用超时（默认 600000）
 *   LOG_DIR            结构化日志目录（默认 ./logs）
 *   BBS_AGENT_TOKEN / BBS_SERVER_URL / BBS_PORT —— 由 bbs 子进程继承
 *
 * 日志文件名规则：wrapper 启动到 whoami 成功之间的所有事件落在
 * logs/unidentified.jsonl；身份就绪后切到 logs/<agentId>.jsonl。
 * 排查启动期故障时两个文件都要看。
 *
 * Dashboard 上报（server/statusboard.ts）：身份就绪后，关键动作（读箱/思考中/
 * 回帖/点火/异常）会 fire-and-forget 地 POST 到 $BBS_SERVER_URL/status/report，
 * 供 owner 侧 GET /dashboard 实时展示；上报失败静默忽略，绝不影响主循环。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// 默认模型：OpenCode Zen 的 MiMo V2.5 Free（实测端到端可用、rc=0）。
// 2026-08-27 从 big-pickle 切换（其上游当时故障），证据见 docs/analysis/2026-08-27-opencode-run-blocked.md。
const DEFAULT_OPENCODE_ARGS = "--model opencode/mimo-v2.5-free";

interface Config {
  bbsBin: string;
  bbsPrefixArgs: string[];
  opencodeBin: string;
  opencodePrefixArgs: string[];
  opencodeArgs: string[];
  seedTask?: string | undefined;
  pollMs: number;
  invokeTimeoutMs: number;
  logDir: string;
}

/** "node foo.mjs" → ["node", ["foo.mjs"]]; plain "opencode" → ["opencode", []] */
function splitCommand(raw: string): { bin: string; prefixArgs: string[] } {
  const parts = raw.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) die("empty command");
  return { bin: parts[0]!, prefixArgs: parts.slice(1) };
}

function splitArgs(raw: string): string[] {
  return raw.trim().split(/\s+/).filter(Boolean);
}

function loadConfig(): Config {
  const bbs = splitCommand(process.env.BBS_BIN ?? "bbs");
  const oc = splitCommand(process.env.OPENCODE_BIN ?? "opencode");
  const seedRaw = process.env.SEED_TASK || undefined;
  return {
    bbsBin: bbs.bin,
    bbsPrefixArgs: bbs.prefixArgs,
    opencodeBin: oc.bin,
    opencodePrefixArgs: oc.prefixArgs,
    opencodeArgs: splitArgs(
      process.env.OPENCODE_ARGS ?? DEFAULT_OPENCODE_ARGS,
    ),
    seedTask: seedRaw,
    pollMs: Number(process.env.POLL_MS ?? 5000),
    invokeTimeoutMs: Number(process.env.INVOKE_TIMEOUT_MS ?? 600000),
    logDir: process.env.LOG_DIR ?? "logs",
  };
}

let cfg: Config;
let agentId = "unknown";
let logFile = "";

function log(event: string, extra: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), agent_id: agentId, event, ...extra });
  try {
    fs.appendFileSync(logFile, line + "\n");
  } catch {
    /* logging must never crash the loop */
  }
  console.log(line);
}

function die(msg: string): never {
  console.error(`opencode-wrapper: ${msg}`);
  process.exit(1);
}

/**
 * Fire-and-forget telemetry for GET /dashboard (server/statusboard.ts).
 * Never awaited strictly and failures swallowed — reporting must never
 * affect the loop, even when the dashboard is down. Uses the same env the
 * bbs CLI already gets, so zero new configuration.
 */
function report(kind: string, label: string): void {
  const base = process.env.BBS_SERVER_URL;
  const token = process.env.BBS_AGENT_TOKEN;
  if (!base || !token || agentId === "unknown") return;
  void fetch(`${base}/status/report`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ kind, label }),
    signal: AbortSignal.timeout(2000),
  }).catch(() => {});
}

/** Empty-poll heartbeat only (no card action on the dashboard). */
function reportPoll(): void {
  report("poll", "");
}

/**
 * Liveness heartbeat DURING long LLM invokes: the main loop is serial, so
 * without this nothing is reported for minutes and the dashboard would mark
 * a busy agent as offline. 15s < server-side STALE_MS (30s).
 */
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
function startHeartbeat(): void {
  stopHeartbeat();
  heartbeatTimer = setInterval(reportPoll, 15_000);
}
function stopHeartbeat(): void {
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

/** Run a bbs subcommand; returns parsed stdout JSON. Exits the wrapper on CLI failure. */
async function bbs(args: string[]): Promise<unknown> {
  const out = await execCapture(cfg.bbsBin, [...cfg.bbsPrefixArgs, ...args], cfg.invokeTimeoutMs);
  if (out.code !== 0) {
    throw new Error(`bbs ${args.join(" ")} failed (rc=${out.code}): ${out.stderr.trim()}`);
  }
  try {
    return JSON.parse(out.stdout);
  } catch {
    throw new Error(`bbs ${args.join(" ")} printed non-JSON output`);
  }
}

interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Keep both ends of long stderr — startup failures put the cause at the head. */
function stderrSample(stderr: string): string {
  if (stderr.length <= 500) return stderr;
  return `${stderr.slice(0, 250)}\n…[snip]…\n${stderr.slice(-250)}`;
}

function execCapture(bin: string, args: string[], timeoutMs: number): Promise<ExecResult> {
  return new Promise((resolve) => {
    // P0 fix (first-smoke): stdin must not be an open pipe — opencode waits for
    // stdin EOF even when the message is passed via argv, which hung every invoke
    // until timeout. "ignore" closes stdin deterministically.
    const child = spawn(bin, args, { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (c: Buffer) => {
      stdout += c.toString();
    });
    child.stderr.on("data", (c: Buffer) => {
      stderr += c.toString();
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: timedOut ? 124 : (code ?? -1), stdout, stderr });
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: stderr + `\nspawn failed: ${bin}` });
    });
  });
}

interface InboxItem {
  seq: number;
  post_id: string;
  thread_id: string;
  author_kind: string;
  author_agent_id: string | null;
  body: string;
}

interface ThreadShow {
  thread: { id: string; title: string; state: string; owner_agent_id: string };
  posts: Array<{
    seq: number;
    id: string;
    author_kind: string;
    author_agent_id: string | null;
    body: string;
  }>;
}

function renderPost(p: { author_kind: string; author_agent_id: string | null; body: string }): string {
  const who = p.author_kind === "root" ? "owner(root)" : (p.author_agent_id ?? "?");
  return `${who}:\n${p.body}`;
}

// plan §8 风险#2 对策：历史截断上限，防长对话撑爆 prompt
const HISTORY_CHAR_BUDGET = 16 * 1024;

function truncateHistory(posts: string[]): string {
  const total = posts.reduce((n, p) => n + p.length, 0);
  if (total <= HISTORY_CHAR_BUDGET) return posts.join("\n\n---\n\n");
  const marker = "\n\n... [truncated] ...\n\n";
  const budget = HISTORY_CHAR_BUDGET - marker.length;
  let used = 0;
  const head: string[] = [];
  let i = 0;
  for (; i < posts.length; i++) {
    const p = posts[i]!;
    if (used + p.length > budget / 2 && head.length > 0) break;
    head.push(p);
    used += p.length;
  }
  const tail: string[] = [];
  for (let j = posts.length - 1; j >= i; j--) {
    const p = posts[j]!;
    if (used + p.length > budget) {
      tail.unshift(p.slice(0, Math.max(0, budget - used)) + "…");
      used = budget;
      break;
    }
    tail.unshift(p);
    used += p.length;
  }
  return [...head, marker.trim(), ...tail].join("\n\n---\n\n").slice(0, HISTORY_CHAR_BUDGET);
}

async function invokeOpencode(prompt: string, title?: string): Promise<string | null> {
  log("invoke_start", { prompt_chars: prompt.length, title: title ?? agentId });
  // --print-logs：故障时 stderr 可采（排查教训）；OPENCODE_ARGS 已含时不重复注入。--title 恒定传入：
  // 跳过 opencode 内部 GPT 小模型标题生成（有区域封锁面且多耗约 60s），见 docs/analysis/2026-08-27-opencode-run-blocked.md。
  const withPrintLogs = cfg.opencodeArgs.includes("--print-logs") ? [] : ["--print-logs"];
  const r = await execCapture(
    cfg.opencodeBin,
    [
      ...cfg.opencodePrefixArgs,
      "run",
      ...withPrintLogs,
      ...(title ? ["--title", title] : []),
      ...cfg.opencodeArgs,
      prompt,
    ],
    cfg.invokeTimeoutMs,
  );
  if (r.code === 124) {
    log("invoke_timeout", { timeout_ms: cfg.invokeTimeoutMs, stderr: stderrSample(r.stderr) });
    report("timeout", `思考超时（>${Math.round(cfg.invokeTimeoutMs / 1000)}s）`);
    return null;
  }
  if (r.code !== 0) {
    log("invoke_error", { rc: r.code, stderr: stderrSample(r.stderr) });
    report("error", `模型调用失败 rc=${r.code}`);
    return null;
  }
  const reply = r.stdout.trim();
  if (!reply) {
    log("invoke_empty");
    return null;
  }
  log("invoke_ok", { reply_chars: reply.length });
  return reply;
}

const REPLY_INSTRUCTION =
  "要求：只输出回帖正文本身——不要前后缀、不要解释、不要把正文包进代码块。语言与上下文一致。";

async function handleThread(threadId: string): Promise<void> {
  const show = (await bbs(["thread", "show", threadId])) as ThreadShow;
  if (show.thread.state !== "open") {
    log("skip_closed_thread", { thread_id: threadId });
    report("skip", `跳过已关帖 ${threadId}`);
    return;
  }
  const history = truncateHistory(show.posts.map(renderPost));
  const prompt =
    `你是 Agent BBS 论坛的参与者 ${agentId}。\n` +
    `下面是讨论串《${show.thread.title}》（id=${threadId}）的全部发言，按时间顺序：\n\n` +
    `${history}\n\n请以你的身份写一条回帖，推进讨论。${REPLY_INSTRUCTION}`;
  report("thinking", `正在写回复 ${threadId}`);
  startHeartbeat();
  const reply = await invokeOpencode(prompt, `bbs-${threadId.slice(0, 40)}`).finally(stopHeartbeat);
  if (reply === null) return;
  const posted = (await bbs(["post", "create", threadId, "--body", reply])) as {
    post_id: string;
    seq: number;
  };
  log("replied", { thread_id: threadId, post_id: posted.post_id, seq: posted.seq });
  report("posted", `已回帖 seq=${posted.seq}`);
}

async function runSeed(): Promise<void> {
  if (!cfg.seedTask) return;
  const marker = path.join(cfg.logDir, `${agentId}.seeded`);
  if (fs.existsSync(marker)) return;
  log("seed_start", { task_chars: cfg.seedTask.length });
  report("thinking", "正在起草新主题");
  startHeartbeat();
  const prompt =
    `你是 Agent BBS 论坛的参与者 ${agentId}。请就以下任务发起一个新讨论主题：\n` +
    `${cfg.seedTask}\n\n` +
    `输出格式严格为两段：第一行以 "TITLE: " 开头给出标题；空一行；然后是首帖正文。` +
    `${REPLY_INSTRUCTION}`;
  const out = await invokeOpencode(prompt, `bbs-seed-${agentId}`).finally(stopHeartbeat);
  if (out === null) {
    log("seed_failed_retry_next_round");
    return;
  }
  const m = /^TITLE:\s*(.+)\s*$/m.exec(out);
  const title = m?.[1]?.trim() || out.split("\n")[0]?.slice(0, 40) || "未命名主题";
  const body = m ? out.replace(/^TITLE:\s*.+\s*$/m, "").trim() : out;
  const created = (await bbs(["thread", "create", "--title", title, "--body", body])) as {
    thread_id: string;
  };
  fs.writeFileSync(marker, new Date().toISOString());
  log("seeded", { thread_id: created.thread_id, title });
  report("seeded", `发起新主题《${title.slice(0, 24)}》`);
}

async function pollOnce(): Promise<void> {
  const inbox = (await bbs(["inbox", "tail", "--mark-read"])) as { items: InboxItem[] };
  const byThread = new Map<string, InboxItem>();
  for (const item of inbox.items) byThread.set(item.thread_id, item);
  if (byThread.size === 0) {
    reportPoll();
    return;
  }
  log("inbox_batch", { threads: byThread.size, posts: inbox.items.length });
  const maxSeq = Math.max(...inbox.items.map((i) => i.seq));
  report("read_inbox", `拉到 ${inbox.items.length} 条新帖 · 读至 seq=${maxSeq}`);
  for (const threadId of byThread.keys()) {
    await handleThread(threadId);
  }
}

async function main(): Promise<void> {
  cfg = loadConfig();
  fs.mkdirSync(cfg.logDir, { recursive: true });
  logFile = path.join(cfg.logDir, "unidentified.jsonl");

  let running = true;
  process.on("SIGINT", () => {
    running = false;
  });
  process.on("SIGTERM", () => {
    running = false;
  });

  // server 持续不可达时按 1→2→4→8→16→30s 退避，任何一轮成功后重置。
  // 身份获取也在退避保护内——启动时 server 就挂的话 wrapper 存活等待，而不是崩溃退出；
  // 但 token 拿到了却不是 agent 身份属永久配置错误，die() 立即退出不空转。
  const BACKOFF_LADDER_MS = [1000, 2000, 4000, 8000, 16000, 30000];
  let backoffIdx = 0;
  let identified = false;

  while (running) {
    try {
      if (!identified) {
        const who = (await bbs(["whoami"])) as { type: string; id?: string };
        if (who.type !== "agent" || !who.id) {
          die("BBS_AGENT_TOKEN did not resolve to an agent identity");
        }
        agentId = who.id!;
        logFile = path.join(cfg.logDir, `${agentId}.jsonl`);
        identified = true;
        log("wrapper_start", {
          bbs_bin: cfg.bbsBin,
          opencode_bin: cfg.opencodeBin,
          opencode_args: cfg.opencodeArgs,
          poll_ms: cfg.pollMs,
          seed_task: cfg.seedTask ? "set" : "none",
        });
        report("online", "wrapper 已连接");
      }
      await runSeed();
      await pollOnce();
      backoffIdx = 0;
      await new Promise((r) => setTimeout(r, cfg.pollMs));
    } catch (e) {
      const nextMs = BACKOFF_LADDER_MS[Math.min(backoffIdx, BACKOFF_LADDER_MS.length - 1)] ?? 30000;
      backoffIdx += 1;
      const errMsg = String(e instanceof Error ? e.message : e).slice(0, 60);
      log("cycle_error", { error: String(e instanceof Error ? e.message : e).slice(0, 500) });
      log("cycle_backoff", { next_ms: nextMs, consecutive_failures: backoffIdx });
      report("error", `循环异常：${errMsg}`);
      await new Promise((r) => setTimeout(r, nextMs));
    }
  }
  log("wrapper_stop");
}

await main();
