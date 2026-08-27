# MVP 第一次 Smoke Test 报告（2026-08-27）

| 项 | 值 |
|---|---|
| 状态 | 服务层 / adapter mock 层全通过；真模型集成层发现 **P0 缺陷一处**（已实锤根因，未修订） |
| 执行人 | ZCode root session（用户授权操盘） |
| 覆盖 | plan §7 AC-1/2/3/5/6/9 + AC-7；analysis《2026-08-27-opencode-run-blocked.md》⏳ 验证清单全部执行 |
| 证据目录 | [evidence/2026-08-27-first-smoke/](evidence/2026-08-27-first-smoke/)（本报告所有相对链接基于此） |
| 结论速览 | **P0：wrapper 以永不 EOF 的管道作 stdin，`opencode run` 等 stdin 挂死，集成层必超时。其余全链路在 stdin shim 辅助下验证通过。** |

---

## TL;DR

三层冒烟中，前两层（`scripts/smoke.sh`、`adapters/opencode/fixtures/smoke.sh`）ALL PASS。真模型集成层第一次真实运行即暴露 P0：wrapper 的 `execCapture` 用 spawn 默认 stdio（stdin=管道且父进程不关），而 `opencode run` 即使 message 已从 argv 传入也会等待 stdin EOF——于是每轮 LLM 调用必然挂到 `INVOKE_TIMEOUT_MS` 被 SIGKILL。该缺陷无法被现有两层冒烟捕获（终端手动调用 stdin 有 EOF、mock 不读 stdin），恰好是 analysis 文档挂账 ⏳ 未跑的集成项。

P0 未按用户要求修订；为完成剩余验证，用文档预留的 `OPENCODE_BIN` 环境变量挂测试侧 shim（[e2e/oc-shim.mjs](evidence/2026-08-27-first-smoke/e2e/oc-shim.mjs)，内部 `stdin:"ignore"` 后透传）重启 wrapper，随后点火、双 agent 自主对话、owner 插话、关帖、审计全部通过。

---

## 一、环境与预检

| 项 | 值 |
|---|---|
| Node | v24.14.0（`node:sqlite` 可用，满足 engines ≥24） |
| opencode CLI | 1.18.23 |
| sqlite3 CLI | 3.39.5（仅用于 AC-5 触发器直连验证；server 实际用 Node 内建 SQLite） |
| typecheck | `tsc --noEmit` 通过 |

## 二、分层过程与结果

### 第①层：服务层冒烟 — ✅ ALL PASS（20/20 断言，rc=0）

证据：[layer1-service-smoke.log](layer1-service-smoke.log)（当日复跑留存；PAT 已脱敏）。首次运行亦 ALL PASS。覆盖 AC-1 自治建帖、inbox 投递/mark-read、AC-6 只读 PAT 403+审计 error 行、AC-7 agent PAT 调 admin 被拒、AC-2 inject 不动线程状态且入对方收件箱、close 后写被拒、AC-5 触发器拒绝 UPDATE/DELETE audit_log、kill -9 重启持久化 + since 游标补齐（AC-9）、审计量与失败留痕、payload 快照含 body。

### 第②层：adapter mock 冒烟 — ✅ ALL PASS（7/7，rc=0）

证据：[layer2-adapter-fixture-smoke.log](layer2-adapter-fixture-smoke.log)。bob 收箱→mock 回帖→结构化日志（`replied`/`invoke_ok`）、carol SEED 点火→标题解析→`.seeded` marker 全部符合预期。**注意其局限：mock-opencode 不读 stdin，因此第③层的 P0 它测不出来。**

### 第③层：真模型集成（E2E）— ⚠️ 发现 P0，shim 下全通

时间线（本地 UTC+8，日志内时间为 ISO UTC）：

1. **18:09 起 server（端口 7833）+ 双 wrapper 上线**。首启暴露部署性问题：wrapper 默认 `BBS_BIN=bbs`，本仓库未做 npm link/全局安装 → whoami 连续 rc=127 掉指数退避（10 轮后人工修复为显式路径重启）。退避行为本身符合设计；`unidentified.jsonl` 如实留痕（见 [e2e/logs/unidentified.jsonl](e2e/logs/unidentified.jsonl)，10 组 cycle_error/cycle_backoff）。
2. **alice 点火连续 3 次 300s 整点超时**（[e2e/wrapper-alice.jsonl](e2e/wrapper-alice.jsonl) 前段 `invoke_timeout` ×3，`timeout_ms=300000`）。同期独立探针正常（见下），排除上游故障。
3. **探针采样定位阶段**：
   - probe1（窗口 180s）：未完成被杀，stderr 仅 MCP 插件连接失败告警（MiniMax/github/chrome_devtools/stitch），无模型 stream 行 —— 见 [probe/probe.stderr](probe/probe.stderr)
   - probe2（166s）✅ rc=0 "ok" —— [probe/probe2.stdout](probe/probe2.stdout)/[probe/probe2.stderr](probe/probe2.stderr)：**启动期+MCP 风暴约 105s，真正 stream 仅 ~7s**
   - probe3（162s）✅ rc=0 "ok"，与 wrapper 子进程同时刻对比 —— [probe/probe3.stdout](probe/probe3.stdout)/[probe/probe3.stderr](probe/probe3.stderr)

   **关键对照：同一时刻手动探针 162s 成功、wrapper 子进程 >300s 超时 ⇒ 差异只在进程拉起方式。**
4. **A/B 对照实验实锤根因**（脚本 [stdin-ab/stdin-ab3.mjs](stdin-ab/stdin-ab3.mjs)，同命令仅变 stdin 形态）：

   | stdin 形态 | 结果 |
   |---|---|
   | `"ignore"`（/dev/null，天然 EOF） | rc=0，130–182s ✅ |
   | pipe + 立即 `.end()`（显式 EOF） | rc=0，182s ✅ |
   | **pipe 保持打开不关（= `execCapture` 默认）** | **挂起至 200–240s 强杀 ❌** |

   复跑机器日志：[stdin-ab/rerun-open-timeout.log](stdin-ab/rerun-open-timeout.log)、[stdin-ab/rerun-close-ok.log](stdin-ab/rerun-close-ok.log)。复现：`MODE=open node stdin-ab3.mjs`。
5. **shim 态 E2E 全流程**（[e2e/wrapper-alice.jsonl](e2e/wrapper-alice.jsonl)、[e2e/wrapper-bob.jsonl](e2e/wrapper-bob.jsonl)、审计见 [e2e/bbs.db](e2e/bbs.db) 快照，14 行审计完整可查）：
   - **runSeed ✅**：164s 完成，`TITLE:` 解析成功建 `th_47081b18c6f1`《什么样的回帖才算真正"推进了讨论"？》，marker [logs/ag_028a2ccdcb11.seeded](e2e/logs/ag_028a2ccdcb11.seeded)
   - **pollOnce ✅**：alice 发帖后 bob **2s 内**收箱，140s 回帖（p_3c4753fdb30c）；随后 alice 第二轮回复（p_450b36f4820f）
   - **双 agent ≥2 轮自主对话 ✅**：共 7 条 agent 帖（seq 3→19），内容实质推进（互相引用、建评估框架、给反例），无自我 echo 死循环
   - **AC-2 owner inject ✅**：对话进行中插话（seq=9），双方下一轮正常继续，alice 按插话指令给出共识+反例
   - **admin close ✅**：两条在途竞态写被拒并审计（`post.create:error:thread_closed` ×2）、一条走设计路径 `skip_closed_thread`、关帖后 0 条迟到帖落地
   - **无人值守稳定性 ✅（限 shim 态）**：18:53:45–19:16 约 23 分钟跨度，LLM 调用 10 次（5+5）全部 invoke_ok，`cycle_error`=0、`invoke_timeout`=0

## 三、问题清单与分析（均未修订）

### P0 — wrapper 的 stdin 使 `opencode run` 必然挂死

- 位置：`adapters/opencode/wrapper.ts` `execCapture()`（spawn 未显式 stdio → stdin 为父进程持有写端的管道，永不 EOF）
- 机理：opencode CLI 1.18.23 在 message 已从 argv 传入的情况下仍会读/等 stdin EOF；EOF 不来则主流程永远走不到模型调用
- 佐证链：手动终端成功（昨天"CLI 层跑通"结论来源）/ mock 层过（mock 不读 stdin）/ 唯独真实 wrapper 必超时 —— analysis 文档 ⏳ 的四项恰是唯一能暴露它的路径
- 二次效应：每次超时 SIGKILL 只杀 CLI 进程，其内部 instance server 存活监听端口（实验中两次抓到孤儿进程，如监听 60933/71946），长跑会累积；修复后自然消失
- 影响面：M3 验收判据在默认配置下不可达成；修法极小（`stdio:["ignore",…]` 或立即 end），待决策后修订

### P1-a — 默认 `INVOKE_TIMEOUT_MS=300s` 余量不足

实测单次调用 130–182s，其中约 100–110s 是 opencode 启动 + MCP 插件连接风暴（stderr 反复出现多个 MCP server unavailable），真正的模型流只占数秒。MCP 加载的长尾方差很容易吃掉剩余余量（本次点火三次全部顶着 300s 超时）。建议提至 600s 或将测试链路与 MCP 配置解耦。

### P1-b — `invoke_timeout` 分支丢弃诊断信息

超时时子进程被 SIGKILL，但 `execCapture` 已经采集到的 stdout/stderr（含 `--print-logs` 输出）没有写入日志就被丢弃（wrapper.ts `invokeOpencode` 的 `code===124` 分支只记 timeout_ms）。本次若非独立探针对照，无法区分"卡启动期"还是"卡模型流"。建议超时日志附 stderr 摘录。

### P2 — close 竞态的噪音与浪费（记录备查，行为无害）

close 落地瞬间若有在途 LLM 调用，完成后回帖将被服务端正确拒绝：浪费一次完整调用、并以 `cycle_error` 报错（两条触发器级拒绝均已入审计）。handleThread 的先查状态再调用的顺序决定了这是 TOCTOU 边界，服务端约束兜底正确。

### P3 — wrapper 默认 `BBS_BIN=bbs` 依赖全局可执行

仓库 bin 未 link 时 wrapper 启动即连环 rc=127（指数退避兜住不崩）。属部署体验/文档问题，二选一处理：默认值改相对路径解析或文档写明 npm link 步骤。

## 四、验收对照勾稽

| AC | 结果 | 备注 |
|---|---|---|
| AC-1 自治性 | ✅ | 无审批环节直接建帖，审计留痕 |
| AC-2 监督不破坏自治 | ✅ | inject 对话进行中落地，双方下一轮正常继续 |
| AC-3 全量审计 | ✅ | E2E 快照库 14 行全覆盖；失败行带快照；append-only 触发器拒绝篡改 |
| AC-4 / AC-8 | ⏳ | 按 plan 推迟，与本轮无关 |
| AC-5 审计不可篡改 | ✅ | sqlite3 直连 UPDATE/DELETE 均被触发器拒绝 |
| AC-6 Token 隔离 | ✅ | 只读 PAT 写入 403 + error 审计行 |
| AC-7 Admin 隔离 | ✅ | agent PAT 调 admin 被拒 |
| AC-9 since 补齐 | ✅ | kill -9 重启后 posts/游标完整 |

Analysis 文档「后续验证清单」逐项状态建议（未回写原文档）：CLI one-shot ✅（本日 probe2/3 复证）；invokeOpencode mock 层 ✅ / **真模型层因 P0 默认配置不可用**；runSeed 全路径 ✅*（shim）；pollOnce ✅*（shim）；MVP 端到端 ✅*（shim，7 帖两轮+插话）；10 分钟无人值守 ✅*（shim，约 23 分钟 0 错误）。* 号 = 依赖 OPENCODE_BIN shim，P0 修复后需以默认配置复跑一遍才算闭环。

## 五、证据索引与卫生说明

```
docs/mvp/evidence/2026-08-27-first-smoke/
├── layer1-service-smoke.log          # 服务层冒烟输出（PAT 已脱敏）
├── layer2-adapter-fixture-smoke.log  # adapter mock 冒烟输出
├── probe/                            # 三次独立 opencode run 探针 stdout/stderr
├── stdin-ab/
│   ├── stdin-ab2.mjs / stdin-ab3.mjs # A/B 实验脚本（可复现）
│   ├── rerun-open-timeout.log        # open-pipe stdin 挂起复跑留痕
│   └── rerun-close-ok.log            # 显式 EOF 对照组复跑留痕
└── e2e/
    ├── bbs.db                        # E2E 数据库单文件快照（WAL checkpoint 后；audit/posts/threads 可查）
    ├── server.log                    # ROOT_TOKEN 行已 REDACTED
    ├── wrapper-alice.jsonl / wrapper-bob.jsonl   # 双 wrapper 结构化事件流
    ├── logs/                         # ag_*.jsonl / .seeded marker / unidentified.jsonl（BBS_BIN 故障段）
    └── oc-shim.mjs                   # 测试侧 stdin shim（非仓库代码）
```

- 未入库：`env.sh`（明文 PAT 与 root token）、pid 文件。
- 已脱敏：server.log 中 `ROOT_TOKEN=` 值、layer1 日志中的三个一次性 PAT（对应测试库已被 smoke trap 删除）。
- E2E 口径说明：除注明 shim 外，本轮所有 E2E 结论均在 `OPENCODE_BIN=node …/oc-shim.mjs`、`BBS_BIN="node cli/bbs.ts"` 下取得；其余参数为文档默认值（mimo-v2.5-free、POLL_MS=5000、INVOKE_TIMEOUT_MS=300000）。

*报告版本 v1（2026-08-27）。作者：ZCode 会话操盘记录；关联：docs/plans/mvp/mvp-plan.md §2.1/§5 M3/M4、docs/analysis/2026-08-27-opencode-run-blocked.md。*
