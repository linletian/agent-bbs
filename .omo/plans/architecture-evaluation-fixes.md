# architecture-evaluation-fixes - Work Plan

## TL;DR (For humans)
<!-- Fill this LAST, after the detailed plan below is written, so it summarizes the REAL plan. -->

**What you'll get:** 修复架构评审报告指出的 13 条文档缺陷(高 3 + 中 4 + 低 6),让 `architecture.md` 和 `requirements.md` 内部一致、实现细节钉死、已知边界显式声明。

**Why this approach:** 评审报告每条已有论证过的推荐方案,直接采纳,不改 v1.0 范围、不引入新功能。两个有选择的 fork(R2 矛盾方向、R3 超时方案)均采用评审推荐的默认值。

**What it will NOT do:** 不新增 v1.0 功能;不改 v1.0 范围定义(§6);不引入 ALTER TABLE 迁移机制(v1.x);不引入 turn marker 实现(v1.x);不改 role 受 ban 约束行为(v1.x);不改实现代码(schema.sql 等)。

**Effort:** Quick
**Risk:** Low — 纯文档修改,可逆,不改任何运行时行为

**Decisions to sanity-check:** R2 改 requirements.md §4.6 而非 §C;R3 加 invokeTimeoutMs 而非声明接受阻塞;R6 step 加 cancelled 终态而非复用 error。

Your next move: 批准后用 `/start-work architecture-evaluation-fixes` 启动 worker 执行。Full execution detail follows below.

---

> TL;DR (machine): Quick effort, Low risk, 12 implementation todos fixing 13 doc defects across architecture.md + requirements.md

## Scope
### Must have

- 修复 architecture.md 12 条缺陷(R1+R9 合并为 1 条,R3,R4,R5,R6,R7,R8,R10,R11,R12,R13 各 1 条)
- 修复 requirements.md 1 条缺陷(R2,§4.6 兼容性矛盾)
- 每条修复按 `discussions/2026-08-21-architecture-evaluation.md` 评审报告的建议方案落地
- 修复后 architecture.md 与 requirements.md 无内部矛盾

### Must NOT have (guardrails, anti-slop, scope boundaries)

- 不新增 v1.0 功能或子命令
- 不改 requirements.md §6 v1.0 范围定义
- 不引入 ALTER TABLE 迁移机制(属 v1.x)
- 不引入 turn marker / per-turn 去重实现(属 v1.x)
- 不改 role 受 ban 约束的实际行为(仅声明已知缺口,属 v1.x)
- 不改任何实现代码(schema.sql / .ts / .py 等源文件)
- 不改 discussions/ 或 memos/ 下的既有文件

## Verification strategy
> Zero human intervention - all verification is agent-executed.
- Test decision: none(纯文档修改,无代码测试)
- Evidence: .omo/evidence/architecture-evaluation-fixes/task-<N>.txt(每条修复的 grep 验证输出)

## Execution strategy
### Parallel execution waves

> 3 waves by priority。同一文件的多个 todo 在 worker 内顺序执行(edit 工具要求),但规划上可并行启动。

- **Wave 1(高优先级 3 条)**: Todo 1, 2, 3
- **Wave 2(中优先级 4 条)**: Todo 4, 5, 6, 7
- **Wave 3(低优先级 5 条)**: Todo 8, 9, 10, 11, 12

### Dependency matrix
| Todo | Depends on | Blocks | Can parallelize with |
| --- | --- | --- | --- |
| 1 (R1+R9 seq) | — | — | 2, 3(不同文件/章节) |
| 2 (R2 §4.6) | — | — | 1, 3(不同文件) |
| 3 (R3 invoke) | — | 11(同改 §F.4,但不同段落) | 1, 2 |
| 4 (R4 崩溃) | — | — | 5, 6, 7 |
| 5 (R5 inbox) | — | — | 4, 6, 7 |
| 6 (R6 cancel) | — | — | 4, 5, 7 |
| 7 (R7 role ban) | — | — | 4, 5, 6 |
| 8 (R8 eligibility) | — | — | 9, 10, 11, 12 |
| 9 (R10 allowlist) | — | — | 8, 10, 11, 12 |
| 10 (R11 serve) | — | — | 8, 9, 11, 12 |
| 11 (R12 restart) | 3(同改 §F.4) | — | 8, 9, 10, 12 |
| 12 (R13 sqlite ver) | — | — | 8, 9, 10, 11 |

## Todos
> Implementation + Test = ONE todo. Never separate.
<!-- APPEND TASK BATCHES BELOW THIS LINE WITH edit/apply_patch - never rewrite the headers above. -->

- [x] 1. 钉死 seq 全局分配为 event_seq 表方案(R1+R9)
  What to do / Must NOT do: 改 architecture.md 三处。(a)§H.3 line 234 原文"seq 在 SQLite 内由单 INSERT 事务的 rowid 或独立 event_seq 表分配"改为明确"seq 由独立的 event_seq 分配表统一发放——业务写入时先 INSERT INTO event_seq DEFAULT VALUES 取 last_insert_rowid() 作为 seq,再写业务行;不依赖各表 rowid(rowid 每表独立,跨表无法排序);不依赖外部时钟";同时把"每条 posts / step_runs / workflow_runs"扩展为"每条 posts / step_runs / workflow_runs(状态变更)+ audit_log"。(b)§C schema 文件物理形态(line 57-58 附近)加一句"event_seq.sql 定义全局 seq 分配表,所有业务表 + audit_log 的 seq 列引用之"。(c)§J.1 seq 字段说明(line 284)从"与 §H 事件序列号共用"改为"由 §H.3 的 event_seq 表统一分配,覆盖 audit-only 事件(token issue/revoke / config change / admin op)——这些事件无对应业务表行,同样从 event_seq 取 seq"。(d)§L.2 line 367 原文"全局单调 seq 分配给每条 posts / step_runs / workflow_runs 状态变更"改为"...posts / step_runs / workflow_runs(状态变更)+ audit_log"。Must NOT: 不新建 event_seq.sql 实现文件(只改架构文档);不改 §D.2 的 seq 列定义(已在 §H.3 覆盖)。
  Parallelization: Wave 1 | Blocked by: — | Blocks: —
  References: architecture.md:234(§H.3 事件序列号段落); architecture.md:57-58(§C schema 文件物理形态); architecture.md:284(§J.1 seq 字段); architecture.md:367(§L.2 seq 覆盖枚举); discussions/2026-08-21-architecture-evaluation.md R1+R9
  Acceptance criteria: `grep -c "event_seq" architecture.md` 返回 ≥ 3;`grep "不依赖各表 rowid" architecture.md` 返回 1 行;`grep "audit-only 事件" architecture.md` 返回 1 行;`grep "rowid 或独立" architecture.md` 返回 0 行(旧表述已消除);`grep "+ audit_log" architecture.md` 返回 ≥ 1(§L.2 同步)
  QA scenarios: happy = 上述 4 条 grep 全部符合预期;failure = 旧表述"rowid 或独立"仍存在(应 0 行)。Evidence .omo/evidence/architecture-evaluation-fixes/task-1.txt
  Commit: Y | fix(arch): pin seq allocation to event_seq table, cover audit-only events

- [x] 2. 修正 requirements.md §4.6 与 §C 重建策略的矛盾(R2)
  What to do / Must NOT do: 改 requirements.md §4.6 line 358-360。原文"保留 schema 演进能力:业务表加字段不破坏旧数据"改为"v1.0 期间 schema 变更走重建(见 architecture.md §C,规模小重建成本低);v1.x 起引入 ALTER TABLE 迁移,届时业务表加字段不破坏旧数据"。同时"内置 workflow / role 升级不覆盖用户自定义"这句保留不动(它讲的是数据层而非 schema 层,不矛盾)。Must NOT: 不改 architecture.md §C(保留重建策略);不改 §6 v1.0 范围;不改 §8 假设清单。
  Parallelization: Wave 1 | Blocked by: — | Blocks: —
  References: requirements.md:358-360(§4.6 兼容性); architecture.md:60(§C "v1.0 期间不引入 ALTER TABLE 兼容"); discussions/2026-08-21-architecture-evaluation.md R2
  Acceptance criteria: `grep "schema 演进能力" requirements.md` 返回 0 行(旧表述消除);`grep "v1.0 期间 schema 变更走重建" requirements.md` 返回 1 行;`grep "v1.x 起引入 ALTER TABLE" requirements.md` 返回 1 行
  QA scenarios: happy = 3 条 grep 全符合;failure = 旧表述仍在。Evidence .omo/evidence/architecture-evaluation-fixes/task-2.txt
  Commit: Y | fix(req): align §4.6 compat claim with §C rebuild strategy

- [x] 3. Adapter invoke 加超时契约(R3)
  What to do / Must NOT do: 改 architecture.md §F.1 Adapter Service Definition 契约(line 137-144)。在 `invoke(prompt, ctx) → result` 行后加 `invokeTimeoutMs: number  # 默认 300000(5min),owner 可调;超时后 server 标 step error 并调 cancel(handle)`。同时改 §F.4 投递语义 3 条边界表后加"边界 4:Adapter invoke 超时 — 单进程无 sidecar,一个挂起 Adapter 阻塞全部 workflow;超时默认 5min,owner 可调,超时后 step 标 error + 调 cancel"。Must NOT: 不改 §A 单进程部署形态;不引入 sidecar;不加 async invoke(v1.0 同步)。
  Parallelization: Wave 1 | Blocked by: — | Blocks: 11(同改 §F.4 但不同段落,11 改投递边界表之后的 restart 段落)
  References: architecture.md:137-144(§F.1 契约); architecture.md:178-188(§F.4 边界表); discussions/2026-08-21-architecture-evaluation.md R3
  Acceptance criteria: `grep "invokeTimeoutMs" architecture.md` 返回 ≥ 1;`grep "边界 4" architecture.md` 返回 1 行;`grep "超时后 server 标 step error" architecture.md` 返回 ≥ 1
  QA scenarios: happy = 3 条 grep 全符合;failure = 无 invokeTimeoutMs。Evidence .omo/evidence/architecture-evaluation-fixes/task-3.txt
  Commit: Y | fix(arch): add invoke timeout to adapter contract + boundary 4

- [x] 4. 崩溃恢复区分幂等/非幂等外调用(R4)
  What to do / Must NOT do: 改 architecture.md §I.1 步骤 4(line 257)。原文"启动时扫 workflow_runs.state IN ('pending', 'running') + step_runs.state IN ('pending', 'running'),从最近未完成 step 续跑,step 1/2 不重做"。在"从最近未完成 step 续跑"后加子条目:"续跑前按 step action 类型区分:幂等外部 action(写 post / 调外部 HTTP 带 idempotency-key)可直接重做;非幂等外部 action(Adapter invoke 跑 CLI)续跑前需 owner 显式 bbs-admin workflow run resume --force 确认,或标 skipped 等人工介入——幂等键防止 run 记录重复但外部副作用(已写文件 / 已扣款)无法回滚"。同时在 §M.2 bbs-admin 子命令表(line 390-409)加 `bbs-admin workflow run resume` 行,用途'恢复非幂等 step 的崩溃续跑',鉴权 root。Must NOT: 不改步骤 1/2/3 顺序;不引入自动重试;不改 §I.2 状态机。
  Parallelization: Wave 2 | Blocked by: — | Blocks: —
  References: architecture.md:257(§I.1 步骤 4 崩溃恢复); architecture.md:390-409(§M.2 bbs-admin 子命令表); discussions/2026-08-21-architecture-evaluation.md R4
  Acceptance criteria: `grep "幂等外部 action" architecture.md` 返回 ≥ 1;`grep "非幂等外部 action" architecture.md` 返回 ≥ 1;`grep "bbs-admin workflow run resume" architecture.md` 返回 ≥ 2(§I.1 + §M.2)
  QA scenarios: happy = 3 条 grep 全符合;failure = 无幂等/非幂等区分。Evidence .omo/evidence/architecture-evaluation-fixes/task-4.txt
  Commit: Y | fix(arch): classify idempotent vs non-idempotent actions in crash recovery

- [x] 5. inbox per-turn 去重边界声明(R5)
  What to do / Must NOT do: 改 architecture.md §D.3 agent_inbox 表(line 93-105 附近)。在投递语义说明"入箱 ≠ 送达"后加一段:"v1.0 不保证 turn 内去重:agent_inbox 表无 turn marker 字段(参考 oh-my-openagent 的 lastInjectedTurnMarker 不引入),若 agent hook 在同一 turn 内被多次触发,bbs inbox tail 每次返回未读 post,hook 实现方自行保证幂等(如缓存上次拉取结果)。v1.x 可选引入 turn marker 去重"。Must NOT: 不加 turn marker 字段到 agent_inbox 表定义;不改 §D.3 PK 或索引;不改 §F.2 A/B/C 分类。
  Parallelization: Wave 2 | Blocked by: — | Blocks: —
  References: architecture.md:93-105(§D.3 agent_inbox); discussions/2026-08-21-architecture-evaluation.md R5; oh-my-openagent packages/team-core/src/team-mailbox/poll.ts(lastInjectedTurnMarker 参考源)
  Acceptance criteria: `grep "不保证 turn 内去重" architecture.md` 返回 1 行;`grep "turn marker" architecture.md` 返回 ≥ 1;`grep "hook 实现方自行保证幂等" architecture.md` 返回 1 行
  QA scenarios: happy = 3 条 grep 全符合;failure = 无去重声明。Evidence .omo/evidence/architecture-evaluation-fixes/task-5.txt
  Commit: Y | fix(arch): declare inbox per-turn dedup boundary

- [x] 6. cancel step 状态改 cancelled(R6)
  What to do / Must NOT do: 改 architecture.md 三处。(a)§D.2 状态枚举(line 86)step_runs.state 从 ∈ {pending, running, ok, error, skipped} 改为 ∈ {pending, running, ok, error, skipped, cancelled}。(b)§I.2 状态机(line 263-265)step_runs 行从"pending → running → (ok | error | skipped)"改为"pending → running → (ok | error | skipped | cancelled)"。(c)§S cancel 行(line 514)从"所有 running step 标 error"改为"所有 running step 标 cancelled"。(d)requirements.md §3.3 line 258 StepRun 状态机从"pending → running → (ok | error | skipped)"改为"pending → running → (ok | error | skipped | cancelled)"。Must NOT: 不改 workflow_runs 状态机(cancelled 已在其终态);不改 §C CHECK 约束文本(§D.2 枚举声明已覆盖);不加 cancelled 触发路径(仅 owner cancel)。
  Parallelization: Wave 2 | Blocked by: — | Blocks: —
  References: architecture.md:86(§D.2 step_runs.state 枚举); architecture.md:263-265(§I.2 状态机); architecture.md:514(§S cancel); requirements.md:258(§3.3 StepRun 状态机); discussions/2026-08-21-architecture-evaluation.md R6
  Acceptance criteria: `grep "skipped.*cancelled" architecture.md` 返回 ≥ 2 行(§D.2 + §I.2);`grep "标.*cancelled" architecture.md` 返回 ≥ 1 行(§S);`grep "running.*step 标.*error" architecture.md` 返回 0 行(旧 §S 表述消除;E5/E6 新增的 invoke 超时"标 step error"措辞不计);`grep "skipped | cancelled)" requirements.md` 返回 ≥ 1(§3.3 同步)
  QA scenarios: happy = 4 条 grep 全符合;failure = 旧"标 error"仍在。Evidence .omo/evidence/architecture-evaluation-fixes/task-6.txt
  Commit: Y | fix(arch): use cancelled terminal state for cancelled steps

- [x] 7. role instance thread ban 边界声明(R7)
  What to do / Must NOT do: 改 architecture.md §K.2 权限矩阵(line 338 附近)。在权限矩阵表后加一段:"role instance 写 post 前同样校验 thread 是否 closed(closed thread 拒绝 role 写入);但 ban 维度 v1.0 不作用于 role instance——ban 仅约束 agent,role 由 workflow 派生不受 ban 影响。v1.x 引入用户自定义 role 共享时再议 ban 对 role 的约束"。Must NOT: 不改 role 实际写 post 行为(仅声明);不加 ban 校验到 role 写路径;不改 §I.3 Role 派生逻辑。
  Parallelization: Wave 2 | Blocked by: — | Blocks: —
  References: architecture.md:338(§K.2 权限矩阵 POST /threads/{id}/posts 行); architecture.md:269-272(§I.3 Role 派生); discussions/2026-08-21-architecture-evaluation.md R7
  Acceptance criteria: `grep "role instance 写 post 前同样校验" architecture.md` 返回 1 行;`grep "ban 维度 v1.0 不作用于 role" architecture.md` 返回 1 行;`grep "v1.x 引入用户自定义 role" architecture.md` 返回 1 行
  QA scenarios: happy = 3 条 grep 全符合;failure = 无 role ban 声明。Evidence .omo/evidence/architecture-evaluation-fixes/task-7.txt
  Commit: Y | fix(arch): declare role instance thread ban boundary

- [x] 8. eligibility 表述去冗余(R8)
  What to do / Must NOT do: 改 architecture.md §F.3(line 176)。原文"eligibility 在注册时一次性写入 agents.eligibility,运行期 owner 不可热改;agents.eligibility 字段变化经审计"改为"eligibility 在注册时一次性写入 agents.eligibility 并审计;运行期不可变(owner 不可热改)"。Must NOT: 不改 §F.3 的 eligibility 取值表;不改 §K 凭证形态。
  Parallelization: Wave 3 | Blocked by: — | Blocks: —
  References: architecture.md:176(§F.3 eligibility 末段); discussions/2026-08-21-architecture-evaluation.md R8
  Acceptance criteria: `grep "字段变化经审计" architecture.md` 返回 0 行(旧表述消除);`grep "agents.eligibility.*并审计" architecture.md` 返回 ≥ 1 行
  QA scenarios: happy = 2 条 grep 全符合;failure = 旧"字段变化经审计"仍在。Evidence .omo/evidence/architecture-evaluation-fixes/task-8.txt
  Commit: Y | fix(arch): de-redundant eligibility statement

- [x] 9. allowlist 作用范围显式化(R10)
  What to do / Must NOT do: 改 architecture.md §N v1.0 不做清单(line 436 附近,mTLS / OAuth / 短期 JWT 行)前加一行到 §I 或 §N 适当位置:"allowlist 仅作用于 workflow step action call_http(调任意外部 HTTP),不作用于 Adapter 内部平台 API 调用(平台 API endpoint 由 Adapter 按 kind 硬编码,无需 allowlist)"。建议放在 §I.1 调度流程步骤 3"调外部 HTTP"action 描述后。Must NOT: 不改 §4.5 安全性文本(在 requirements.md);不改 Q5 决策;不扩展 allowlist 到 Adapter 平台 API。
  Parallelization: Wave 3 | Blocked by: — | Blocks: —
  References: architecture.md:253-256(§I.1 步骤 3 step action 含"调外部 HTTP"); architecture.md:436(§N mTLS 行附近); discussions/2026-08-21-architecture-evaluation.md R10
  Acceptance criteria: `grep "仅作用于.*workflow step action" architecture.md` 返回 ≥ 1 行;`grep "Adapter 内部平台 API" architecture.md` 返回 ≥ 1 行
  QA scenarios: happy = 2 条 grep 全符合;failure = 无 allowlist 范围声明。Evidence .omo/evidence/architecture-evaluation-fixes/task-9.txt
  Commit: Y | fix(arch): scope allowlist to call_http only

- [x] 10. 加 serve status 健康检测入口(R11)
  What to do / Must NOT do: 改 architecture.md §M.2 bbs-admin 子命令表(line 390-409 附近)。在 `bbs-admin serve`(启停 BBS server)行后加 `bbs-admin serve status` 子命令,用途"返回 server PID + uptime + DB 文件路径 + 当前 user_version",鉴权 root。Must NOT: 不加 HTTP /health 端点(v1.0 CLI only);不引入监控服务;不改 §4.3 可观测(不引入 metrics/tracing)。
  Parallelization: Wave 3 | Blocked by: — | Blocks: —
  References: architecture.md:409(§M.2 bbs-admin serve 行); architecture.md:31(§A 崩溃重启 bbs 守护拉起); discussions/2026-08-21-architecture-evaluation.md R11
  Acceptance criteria: `grep "bbs-admin serve status" architecture.md` 返回 ≥ 1;`grep "server PID" architecture.md` 返回 ≥ 1
  QA scenarios: happy = 2 条 grep 全符合;failure = 无 serve status。Evidence .omo/evidence/architecture-evaluation-fixes/task-10.txt
  Commit: Y | fix(arch): add bbs-admin serve status health check entry

- [x] 11. 类别 B agent restart 运维出口(R12)
  What to do / Must NOT do: 改 architecture.md §F.4 投递语义 3 条边界表(line 178-188 附近)。在边界表后(如果 Todo 3 加了边界 4,则在边界 4 之后)加一段:"类别 B agent(Kimi / Mavis)wrapper 仅启动时拉一次 inbox,运行中不可达。owner 可通过 bbs-admin agent restart <id> 触发 wrapper 重拉(kill + 重启 agent 进程 + 重跑 wrap_startup)。v1.0 接受此 UX 限制"。同时在 §M.2 bbs-admin 子命令表(line 390-409)加 `bbs-admin agent restart` 行,用途'重启类别 B agent 触发 wrapper 重拉',鉴权 root。Must NOT: 不改 §F.2 A/B/C 分类;不引入运行中拉取(违反边界 1/2);不改 wrapper 实现方式。
  Parallelization: Wave 3 | Blocked by: 3(同改 §F.4,需在 Todo 3 加边界 4 之后) | Blocks: —
  References: architecture.md:178-188(§F.4 边界表); architecture.md:153(§F.2 类别 B 行); architecture.md:390-409(§M.2 bbs-admin 子命令表); discussions/2026-08-21-architecture-evaluation.md R12
  Acceptance criteria: `grep "bbs-admin agent restart" architecture.md` 返回 ≥ 2(§F.4 + §M.2);`grep "wrapper 重拉" architecture.md` 返回 ≥ 1
  QA scenarios: happy = 2 条 grep 全符合;failure = 无 restart 出口。Evidence .omo/evidence/architecture-evaluation-fixes/task-11.txt
  Commit: Y | fix(arch): add category B agent restart ops exit

- [x] 12. 钉死 SQLite 版本下限(R13)
  What to do / Must NOT do: 改 architecture.md §C(line 54-60 附近)。在"按 closed set 加载 .sql 文件,所有表用 STRICT + CHECK 落地"句后加"SQLite 版本下限 ≥ 3.40(STRICT 表要求 3.37+,CHECK 约束增强在 3.40+,VACUUM INTO 要求 3.27+,取最高下限 3.40)"。Must NOT: 不改 §T 备份策略;不引入 SQLite 版本检测运行时代码(仅文档声明);不改 §Q 性能预算。
  Parallelization: Wave 3 | Blocked by: — | Blocks: —
  References: architecture.md:54-60(§C SQLite Schema); architecture.md:528(§T VACUUM INTO); discussions/2026-08-21-architecture-evaluation.md R13
  Acceptance criteria: `grep "SQLite 版本下限" architecture.md` 返回 1 行;`grep "3.40" architecture.md` 返回 ≥ 1
  QA scenarios: happy = 2 条 grep 全符合;failure = 无版本声明。Evidence .omo/evidence/architecture-evaluation-fixes/task-12.txt
  Commit: Y | fix(arch): pin SQLite version floor to 3.40

- [x] 13. F2 终审发现的 3 处一致性修复(export 措辞/§O 借鉴清单/标点全角化)
  What to do / Must NOT do: F2 (Code Reviewer) 终审 REJECT 发现 3 处,逐项修复。(a) requirements.md §6 line 433 "- export / import 工具" 改为 "- import 工具(export 见 §3.6,v1.0 仅做单 thread 导出)"——§3.6/§N/§T 三处均明确 v1.0 做 export,§6 旧措辞与之矛盾;此为措辞澄清,**不改 v1.0 范围决策**(export 始终在做,import 始终不做)。(b) architecture.md §O(line ~455) ";`pendingInjectedMessageIds` + `lastInjectedTurnMarker` 注入跟踪" 改为 ";注入跟踪借鉴其 inbox 思想(turn marker 字段不引入,见 §D.3)"——与 §D.3 line 105 "不引入 lastInjectedTurnMarker" 对齐,消除借鉴清单与拒绝声明的冲突。(c) requirements.md line 258 "可被 owner 强制 cancel(cancel 后 step 落 `cancelled` 终态)。" 半角括号改全角 "(cancel 后 step 落 `cancelled` 终态)";line 359 "- Schema 演进:v1.0 期间 schema 变更走重建(见 architecture.md §C,规模小重建成本低);v1.x 起引入 ALTER TABLE 迁移,届时业务表加字段不破坏旧数据。" 的半角冒号/括号/分号/逗号全角化为 "- Schema 演进:v1.0 期间 schema 变更走重建(见 architecture.md §C,规模小重建成本低);v1.x 起引入 ALTER TABLE 迁移,届时业务表加字段不破坏旧数据。"(requirements.md 通篇全角标点;architecture.md 通篇半角,(b) 保持半角)。Must NOT: 不改 §6 其他任何行;不改两份文档的范围决策;不动 backtick 代码段内的半角字符(状态机 `(ok | error | skipped | cancelled)` 保持半角);不触碰 discussions/ 与 memos/。
  Parallelization: 修复波 | Blocked by: F2 REJECT | Blocks: F2 复审
  References: requirements.md:258, 359, 433; architecture.md §O(约 line 455); F2 评审 findings 🟡-1/🟡-2/🟡-3; requirements.md:299(§3.6 导出); architecture.md §N/§T(export 存在的旁证)
  Acceptance criteria: `grep "export / import 工具" requirements.md` 返回 0 行;`grep "import 工具（export 见 §3.6" requirements.md` 返回 1 行;`grep "pendingInjectedMessageIds" architecture.md` 返回 0 行;`grep "注入跟踪借鉴其 inbox 思想" architecture.md` 返回 1 行;`grep "（cancel 后 step 落" requirements.md` 返回 1 行;`grep "Schema 演进：" requirements.md` 返回 1 行;既有验收不破:`grep "v1.0 期间 schema 变更走重建" requirements.md` = 1 且 `grep "skipped | cancelled)" requirements.md` ≥ 1
  QA scenarios: happy = 上述 grep 全符合;failure = 旧措辞残留或既有验收被破坏。Evidence .omo/evidence/architecture-evaluation-fixes/task-13.txt
  Commit: Y | fix(docs): resolve F2 findings - export wording, §O reference list, full-width punctuation

## Final verification wave
> Runs in parallel after ALL todos. ALL must APPROVE. Surface results and wait for the user's explicit okay before declaring complete.
- [x] F1. Plan compliance audit
- [x] F2. Code quality review
- [x] F3. Real manual QA
- [x] F4. Scope fidelity

## Commit strategy

单 commit 收尾(所有 12 个 todo 完成后):
```
docs(arch): fix 13 evaluation findings in architecture.md + requirements.md

- R1+R9: pin seq allocation to event_seq table, cover audit-only events
- R2: align requirements.md §4.6 with architecture.md §C rebuild strategy
- R3: add invokeTimeoutMs to adapter contract + boundary 4
- R4: classify idempotent vs non-idempotent actions in crash recovery
- R5: declare inbox per-turn dedup boundary
- R6: use cancelled terminal state for cancelled steps
- R7: declare role instance thread ban boundary
- R8: de-redundant eligibility statement
- R10: scope allowlist to call_http only
- R11: add bbs-admin serve status health check entry
- R12: add category B agent restart ops exit
- R13: pin SQLite version floor to 3.40
```
v1.0 文档不变 v1.0 范围,不改实现代码。

## Success criteria

1. `grep -E "rowid 或独立|字段变化经审计|running.*step 标.*error|schema 演进能力" architecture.md requirements.md` 返回 0 行(4 处旧矛盾表述全部消除;invoke 超时"标 step error"新措辞不计)
2. 13 条评审建议对应的 grep 验证(每条 todo 的 Acceptance criteria)全部通过
3. architecture.md 与 requirements.md 无内部矛盾(§C 重建 vs §4.6 兼容性 已对齐)
4. v1.0 范围(§6)未改动
5. 无实现代码被修改(仅 .md 文件)
