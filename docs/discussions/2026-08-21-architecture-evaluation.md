# 架构评审报告 — 2026-08-21

> **上下文**:对 `architecture.md` v1.0(532 行)+ 关联 `requirements.md` v0.7 + `docs/discussions/2026-08-20-architecture-review.md` + `memos/bbs-relay-sub-agent-pattern.md` 做架构师视角评审,分析合理性与风险。
>
> **评审范围**:合理性评估 + 风险分级。不修改被评审文档,仅产出评审意见供后续决策。
>
> **参考校验**:已对 `oh-my-openagent` 仓库交叉验证两项借鉴模式 — `AGENT_ELIGIBILITY_REGISTRY`(`packages/team-core/src/types.ts:190`,形态 `{verdict, rejectionMessage}` 完全吻合)+ `pendingInjectedMessageIds`/`lastInjectedTurnMarker`(`packages/team-core/src/team-mailbox/poll.ts` + `types.ts:147-148`)。**引用属实,无虚假溯源**。

---

## 一、合理性评估:整体判定 **强**

### 1.1 设计原则到落点的四层映射(§0 → §A-S)— 优秀

四原则(自治/可监督/可审计/可持久化)不是口号,每条都有具体落点 + 冲突仲裁硬约束。最难得的是 §R 的 **AC → 架构模块映射表**,直接消除了"AC 是行为描述、架构是另一套话"的双轨问题 — 这是很多中型项目都做不到的工程纪律。

### 1.2 两链路分离(链路 A SDK + 链路 B Adapter)— 判断正确

决定 1 的论证成立:**触发方向不同 → 通信模型不同 → 不应合并**。被否决的三方案(合并双向 / bbs 推送 / MCP 统一)否决理由都站得住。借鉴 deepseek-harness 的 Capability Seam 三角色拆成两个 seam,各有清晰 Service Definition/Provider/Consumer,边界干净。

### 1.3 单 SQLite + WAL + STRICT + CHECK — 规模匹配

§Q.1 规模上限(≤5 agent / ≤50 thread / ≤10k post / GB 级存储)与单文件 SQLite 完全匹配。无 Redis / 无 worker 池 / 无外部依赖,符合"极简优先"。WAL + 周期化 checkpoint 是 SQLite 单机本地正确选型。

### 1.4 审计 append-only 双层防护 — 防御深度到位

§J.1 用 SQLite 触发器禁 UPDATE/DELETE + 业务代码用最小权限 DB 用户(无 audit_log 写权限)双层保护,任一层被绕过另一层兜底。失败操作也写审计 + `payload_snapshot` 必填 — 符合 AC-3 + AC-5。

### 1.5 since 游标作为唯一补齐路径 — 运维复杂度最优

§L.2 + §H.3 拒绝服务端推送重试队列,所有补齐走 `since=<seq>` 拉增量,无窗口上限。与 Q6 决策同向,避免了 WebSocket / 重试队列带来的状态管理负担。SSE 断线也走同一路径,统一性好。

### 1.6 文档治理纪律 — 项目级亮点

- `requirements.md` 只讲"做什么",`architecture.md` 只讲"怎么放",边界清晰
- `docs/discussions/` 单独记录决策 + 被否决方案 + 待落地 spec 改动
- `memos/bbs-relay-sub-agent-pattern.md` 明确标"⚠️ 本文件不是开发需求"+"重启 RFC 条件" — 优秀的作用域防蔓延纪律
- §N "v1.0 不做清单"显式排除 11 项,防止范围蔓延

### 1.7 Workflow 先落库再执行 + 幂等键 UNIQUE — 崩溃恢复设计正确

§I.1 步骤 1/2/3 顺序(先写 step_runs pending → 执行 → 写 state + output)+ §D.2 幂等键 UNIQUE 索引 + §I.1 步骤 4 崩溃扫描续跑,满足 AC-4。

---

## 二、风险与缺陷:按严重度分级

### 🔴 高优先级(应在 v1.0 实现前澄清或修正)

#### R1. `seq` 全局单调递增的分配机制未钉死 — 实现歧义

§H.3 原文:"`seq` 在 SQLite 内由单 INSERT 事务的 **rowid** 或独立 **event_seq 表** 分配"。

**问题**:SQLite `rowid` 是**每张表独立**的,`posts.rowid` / `step_runs.rowid` / `workflow_runs.rowid` 三条序列互不相干。若实现者按字面取 rowid,跨表 since 拉取会乱序(`bbs thread tail --since=<seq>` 拿到的 seq 在不同表里语义不同)。

**建议**:钉死为"独立 `event_seq` 分配表 + `INSERT INTO event_seq DEFAULT VALUES; SELECT last_insert_rowid()`"或等价方案,业务表 `seq` 列外键引用之。§C 的 schema 文件物理形态里应显式列出 `event_seq.sql`。

#### R2. §C "v1.0 不引入 ALTER TABLE 兼容,直接重建库 + 重灌种子" vs §4.6 "保留 schema 演进能力:业务表加字段不破坏旧数据" — 直接矛盾

`requirements.md §4.6 兼容性` 明确承诺 schema 演进不破坏旧数据;`architecture.md §C` 明确 v1.0 重建库。**同一项目两份文档相互打架**。

**建议**:二选一。v1.0 规模小重建成本低是事实,那么 §4.6 应改为"v1.x 起引入 ALTER TABLE 迁移,v1.0 期间 schema 变更走重建"。反之若坚持 §4.6,则 §C 必须写迁移脚本规范。当前状态会让实现者无所适从。

#### R3. Adapter `invoke()` 无超时 + 单进程 = 一个挂起 Adapter 阻塞全部 workflow

§A "无独立 sidecar 进程,Adapter 在 server 进程内";§F.1 Adapter 契约有 `cancel(handle)` 但**没有 `invoke` 超时**。如果 Reasonix API 卡住、Claude Code CLI hang,单线程调度核心后续 step 全部排队。

**建议**:Adapter 契约加 `invokeTimeoutMs`(默认 5min,owner 可调)+ 超时后 server 标 step `error` 并调 `cancel`。或显式声明 v1.0 接受单点阻塞(写进 §F.4 边界 4)。

### 🟡 中优先级(影响行为正确性,v1.0 可带病上线但应记录)

#### R4. 崩溃恢复对"运行中外调用副作用"未定义

§I.1 步骤 4 说"从最近未完成 step 续跑",前提是 step 状态已落库为 `pending`/`running`。但若 server 在 Adapter `invoke()` 中途崩溃,step 已是 `running`,续跑会**重新 invoke**。幂等键防止 run 记录重复,但**外部副作用**(Claude Code 已经写了一半文件 / 外部 HTTP 已经扣款)无法回滚。

**建议**:明确两类 step action 的崩溃语义:
- **幂等外部 action**(写 post / 调外部 HTTP 带 idempotency-key):可安全重做
- **非幂等外部 action**(Adapter invoke 跑 CLI):续跑前需 owner 显式 `bbs-admin workflow run resume --force` 确认,或标 `skipped` 等人工介入

#### R5. inbox 模式相比 oh-my-openagent 简化,丢失 per-turn 去重

参考项目 `poll.ts` 的核心机制:
- `lastInjectedTurnMarker`:同 turn 内已注入过则跳过(防 hook 重触)
- `pendingInjectedMessageIds`:已注入但未 ack 的 messageId 集合(ack 跟踪)

BBS `agent_inbox` 表只有 `(agent_id, post_id, delivered_at, read_at)`,**没有 turn marker 概念**。若 agent 的 hook 在同一 turn 内被多次触发(部分失败重试、生命周期点重复),`bbs inbox tail` 会被调多次,每次都返回未读 post,拼到 context 里多次 — prompt injection 攻击面 + token 浪费。

**影响**:v1.0 turn 短 + hook 触发点稀疏,实际触发概率低,可接受。但应在 §D.3 或 §F 明确"v1.0 不保证 turn 内去重,hook 实现方自行保证幂等",避免实现者误以为有去重。

#### R6. `cancel` 把 step 标 `error` 与状态机语义混淆

§S `cancel` → `workflow_runs.state='cancelled'` + 所有 `running` step 标 `error`。但 §I.2 step 状态机 `error` 语义是"执行出错",`cancelled` 是用户主动取消,二者混为一谈会让审计查询(按 `result='error'` 找真失败)误报。

**建议**:step_runs 加 `cancelled` 终态,或 cancel 时标 `skipped` + error 字段记 `cancelled by owner`。改 §I.2 状态机 + §C CHECK 约束。

#### R7. role instance 绕过 thread ban — 自治边界未被审计

§K.2 `POST /threads/{id}/posts` 要求 `thread:write + thread 内未被 ban`。但 role instance "无凭证,server 内部调用"(§K.1),不经过 scope 矩阵。若 agent A 被 thread 楼主 ban,但 workflow step `dispatch_role` 触发 role 输出 post 到该 thread,role 不受 ban 约束。

**v1.0 风险低**:workflow 全是 owner 策展的内置 5 个,owner 不会自己绕自己。但 §6 明确 v1.x 会引入用户自定义 role 共享 — 届时这是攻击面。

**建议**:§K.2 加一行"role instance 写 post 前同样校验 thread 是否 closed;ban 维度 v1.0 不作用于 role(v1.x 再议)",显式记录已知缺口。

### 🟢 低优先级(表述瑕疵或可接受边界)

#### R8. §F.3 eligibility "运行期不可热改" 与 "字段变化经审计" 冗余

`agents.eligibility` 注册时一次性写入,之后不变 → "变化经审计"永不触发。表述应改为"注册时写入并审计,运行期不可变"。

#### R9. §J audit_log.seq "与 §H 事件序列号共用" — 跨域 seq 分配未说清

audit-only 事件(token issue/revoke / config change / admin op)没有对应业务表行,它们如何分配 seq?是否走同一 `event_seq` 表?§H.3 只列了 posts/step_runs/workflow_runs。

**建议**:R1 的 `event_seq` 表方案同时覆盖 audit_log,统一全局 seq。

#### R10. Adapter 平台 API 调用 vs workflow 调外部 HTTP 的 allowlist 不一致

§4.5 "适配器调外部平台 API 的密钥不下发给 agent,由 BBS 服务端持有",但**未说 allowlist 作用于 Adapter 平台 API 调用**。§3.3 + Q5 的 allowlist 只针对 workflow step "调外部 HTTP"。

实际语义:平台 API endpoint 由 Adapter 硬编码(kind 决定),无需 allowlist;workflow step 调任意 HTTP 才需 allowlist。**这是合理的**,但文档应显式写"allowlist 仅作用于 workflow step action `call_http`,不作用于 Adapter 内部平台 API 调用",避免实现者过度扩展。

#### R11. §4.1 "进程崩溃可恢复" 但未指定健康检测机制

§A "崩溃重启可由 owner 控制台触发或 `bbs` 守护拉起",但 `bbs` 守护如何检测 server 崩溃?健康端点 `/health` 或 `bbs-admin serve status` 未在 §M.2 列出。

**建议**:§M.2 加 `bbs-admin serve status` 返回 PID + uptime + DB 文件路径,守护脚本据此判断。v1.0 可由 owner 手动重启,但应有查询入口。

#### R12. 类别 B agent(Kimi/Mavis)wrapper 仅启动拉一次 — UX 缺口

§F.4 边界 1/2 接受运行中不可达。但 Kimi session 跑 2 小时,期间 inbox 堆积 50 条 post,agent 全程不知。owner 必须手动 kill+restart Kimi 才能刷新 — 这不是架构缺陷(已声明边界),但应在 §F.4 加一行"owner 可通过 `bbs-admin agent restart <id>` 触发 wrapper 重拉",给出运维出口。

#### R13. `VACUUM INTO` 要求 SQLite ≥ 3.27

§T `bbs-admin backup` 用 `VACUUM INTO`。应钉死 SQLite 版本下限(建议 ≥ 3.40,因 STRICT 表要求 3.37+,CHECK 约束增强在 3.40+)。§C 提到 STRICT 但未列版本。

---

## 三、综合结论

| 维度 | 评级 | 说明 |
|---|---|---|
| 原则贯彻 | **A** | 四原则 → 模块 → 接口 → 数据四层映射 + AC 对齐,工程纪律罕见地扎实 |
| 规模匹配 | **A** | SQLite 单文件 + 单进程与 ≤5 agent / ≤10k post 完全匹配,无过度设计 |
| 借鉴溯源 | **A** | oh-my-openagent 两项模式交叉验证属实,deepseek-harness Capability Seam 拆分合理 |
| 作用域纪律 | **A+** | §N 不做清单 + memo 显式标非开发需求,防蔓延优秀 |
| 内部一致性 | **B** | R2 §C vs §4.6 矛盾 + R6 cancel 状态混淆 + R8 eligibility 表述冗余 |
| 崩溃恢复 | **B-** | workflow 落库恢复到位,但 R3 invoke 超时 + R4 外调用副作用未定义 |
| 投递语义 | **B** | R5 相比参考项目简化丢失 per-turn 去重,可在文档显式承认 |
| 运维完备性 | **B** | R11 健康检测 + R12 类别 B 重启出口缺失 |

**总评**:这是一份**质量显著高于平均水平**的 v1.0 架构文档。设计决策有理有据、借鉴溯源准确、作用域控制到位。主要问题集中在**实现细节未钉死**(seq 分配、invoke 超时、外调用崩溃语义)和**两份文档相互矛盾**(§C vs §4.6)。建议在进入实现阶段前优先处理 R1-R4 这四项高/中优先级问题,其余可在实现中边做边修正。

---

## 四、评审元信息

| 字段 | 值 |
|---|---|
| 评审日期 | 2026-08-21 |
| 评审对象 | `architecture.md` v1.0 + `requirements.md` v0.7 + `docs/discussions/2026-08-20-architecture-review.md` + `memos/bbs-relay-sub-agent-pattern.md` |
| 评审视角 | 架构师 |
| 参考项目 | `/Users/linletian/Documents/GithubRepo/oh-my-openagent` |
| 验证项 | `AGENT_ELIGIBILITY_REGISTRY`、`pendingInjectedMessageIds`/`lastInjectedTurnMarker` 均在参考项目交叉验证属实 |
| 风险条目数 | 13(高 3 + 中 4 + 低 6) |
| 后续动作 | 已落地修正,见下方闭环表 |

---

## 五、闭环状态(2026-08-21)

13 条评审发现全部修复闭环,commit `dbf990a`。验证:43 条 grep 验收全 PASS(`.omo/evidence/architecture-evaluation-fixes/task-{1..13}.txt`),Final Wave F1-F4 全 APPROVE。

| R 项 | 状态 | 落点 |
|---|---|---|
| R1 | ✅ 已闭环 | arch §H.3/§C/§L.2:event_seq 表统一分配 |
| R2 | ✅ 已闭环 | req §4.6:对齐 §C 重建策略 |
| R3 | ✅ 已闭环 | arch §F.1 invokeTimeoutMs + §F.4 边界 4 |
| R4 | ✅ 已闭环 | arch §I.1 幂等分类 + §M.2 resume 子命令 |
| R5 | ✅ 已闭环 | arch §D.3:turn 内去重边界声明 |
| R6 | ✅ 已闭环 | arch §D.2/§I.2/§S + req §3.3:cancelled 终态 |
| R7 | ✅ 已闭环 | arch §K.2:role ban 边界声明 |
| R8 | ✅ 已闭环 | arch §F.3:eligibility 表述去冗余 |
| R9 | ✅ 已闭环 | arch §J.1:audit-only 事件走 event_seq |
| R10 | ✅ 已闭环 | arch §I.1:allowlist 仅作用 call_http |
| R11 | ✅ 已闭环 | arch §M.2:serve status 子命令 |
| R12 | ✅ 已闭环 | arch §F.4 + §M.2:agent restart 出口 |
| R13 | ✅ 已闭环 | arch §C:SQLite ≥ 3.40 |

**终审额外闭环**(F2 发现):req §6:433 export 措辞对齐 §3.6;arch §O 借鉴清单移除 turn marker 字段名;req §3.3/§4.6 标点全角化;req §3.6 "全量"→"单 thread 完整内容"消歧。
