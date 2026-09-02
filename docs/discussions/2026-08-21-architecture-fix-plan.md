# 架构评审修复计划 — 2026-08-21

> **来源**:`docs/discussions/2026-08-21-architecture-evaluation.md` 的 13 条发现(R1-R13)。
>
> **目的**:把评审发现转为可执行修复项,按依赖关系排出顺序,每项给出变更范围、影响文档、验收标准。
>
> **范围**:仅针对评审发现。不引入新需求,不扩展 v1.0 范围。
>
> **执行原则**:
> - 文档级表述修正可直接改 `architecture.md` / `requirements.md`(无新决策)
> - 涉及设计选择的(状态机、seq 机制、超时策略)需先在 `docs/discussions/` 走决策流程,拍板后再改文档
> - 每个修复项落地后,关联评审条目标记为"已闭环"在 `architecture-evaluation.md` 末尾维护

---

## 一、修复项分组与执行顺序

按**根因聚类 + 依赖关系**分 5 组,G1 → G5 顺序执行(组内可并行)。

| 组 | 含 R 项 | 类型 | 是否需新决策 |
|---|---|---|---|
| G1 | R1 + R9 | seq 分配机制统一 | 是 — 选定分配方案 |
| G2 | R3 + R4 | Adapter 调用生命周期规范 | 是 — 超时与崩溃语义选择 |
| G3 | R2 + R6 + R7 | 文档矛盾与状态机语义 | 是 — 三处二选一 |
| G4 | R5 + R12 | 投递语义补充声明 | 否 — 仅显式化已知边界 |
| G5 | R8 + R10 + R11 + R13 | 表述瑕疵与版本钉死 | 否 — 直接改 |

**依赖**:G1 影响审计 schema(G3 的 R6 cancel 状态机改动需先有 seq 表),建议 G1 → G3。G2/G4/G5 相对独立,可并行。

---

## 二、G1:全局 seq 分配机制(R1 + R9)

### 决策点:seq 分配方案选型

| 候选 | 机制 | 优劣 |
|---|---|---|
| A | 独立 `event_seq` 表 + `INSERT ... DEFAULT VALUES; SELECT last_insert_rowid()` | 全局唯一,跨表统一;每次写多一次 INSERT,微开销 |
| B | 业务表共享 `seq` 列 + 应用层从 `singleton_state` 取并自增 | 无额外表;需加锁防并发,单进程下可行 |
| C | 各表 rowid + 表名前缀编码(如 `posts:123`) | 实现简单;`bbs thread tail --since` 跨表比较失效 |

**推荐 A**:语义最干净,跨表 since 拉取无歧义,与 §J audit_log 共用同一 seq 源(R9 同根因)。

### 修复项 G1.1:钉死 seq 分配方案

- **决策流程**:在 `docs/discussions/` 开新议题,选定方案 A/B/C,写明选型理由
- **影响文档**:
  - `architecture.md §C` schema 文件物理形态加 `event_seq.sql`(若选 A)
  - `architecture.md §H.3` 改"rowid 或 event_seq 表"为确定方案,删歧义
  - `architecture.md §J.1` audit_log.seq 显式声明走同一 event_seq 源
- **验收**:
  - §H.3 文本无"或"歧义,只剩单一方案
  - §C schema 列表含 seq 分配表文件
  - 跨表 since 拉取语义文档化:`bbs thread tail --since=N` 拿到的是**所有事件类型**(post/step/run/audit)中 seq > N 的项,顺序保证单调

### 修复项 G1.2:补 audit-only 事件的 seq 分配(R9 闭环)

依赖 G1.1 选定方案。若选 A:audit_log INSERT 前先 INSERT event_seq 拿 seq,写入 audit_log.seq。无需新决策,随 G1.1 落地。

---

## 三、G2:Adapter 调用生命周期规范(R3 + R4)

### 决策点:Adapter invoke 超时与崩溃语义

| 候选 | invoke 超时 | 崩溃恢复 | 优劣 |
|---|---|---|---|
| A | 加 `invokeTimeoutMs`(默认 5min,owner 可调) | 超时标 step `error` + 调 `cancel` | 行为可预期;实现需异步取消 |
| B | 无超时,v1.0 接受单点阻塞 | 崩溃后续跑需 owner 显式 `--force` | 实现简单;UX 差 |
| C | 加超时,但崩溃后 step 标 `skipped` 等人工 | 介于 A/B 之间 | 安全;需 owner 介入 |

**推荐 A**:超时是必要的安全网,owner 可调;崩溃后续跑对外部副作用 step 加 `--force` 确认(借鉴 G2 决策点)。

### 修复项 G2.1:Adapter 契约加超时(R3 闭环)

- **决策流程**:`docs/discussions/` 议题选 A/B/C
- **影响文档**:
  - `architecture.md §F.1` Adapter Service Definition 加 `invokeTimeoutMs?: number` 字段
  - `architecture.md §F.4` 加"边界 4:invoke 超时默认 5min,owner 可调;超时后 step 标 error + 调 cancel"
- **验收**:§F.1 契约含超时字段,§F.4 边界表多一行

### 修复项 G2.2:崩溃恢复对外调用副作用分类(R4 闭环)

依赖 G2.1。明确两类 step action:
- **幂等外部 action**(写 post / 调外部 HTTP 带 idempotency-key):崩溃续跑可安全重做
- **非幂等外部 action**(Adapter invoke 跑 CLI):崩溃续跑需 owner `bbs-admin workflow run resume --force` 确认,或标 `skipped` 等人工

- **影响文档**:
  - `architecture.md §I.1` 步骤 4 改写,分类处理
  - `architecture.md §M.2` 加 `bbs-admin workflow run resume --force <wr_id>` 子命令
- **验收**:§I.1 步骤 4 含两类语义;§M.2 含 resume 子命令

---

## 四、G3:文档矛盾与状态机语义(R2 + R6 + R7)

### 修复项 G3.1:§C vs §4.6 矛盾解决(R2 闭环)

**决策点**:二选一
- **选项 X**:v1.0 接受重建库不兼容,改 `requirements.md §4.6` 为"v1.x 起引入 ALTER TABLE 迁移"
- **选项 Y**:坚持 §4.6,改 `architecture.md §C` 写迁移脚本规范

**推荐 X**:v1.0 规模小重建成本低是事实,§4.6 当前表述是过度承诺。

- **决策流程**:`docs/discussions/` 议题拍板 X/Y
- **影响文档**(选 X):`requirements.md §4.6` 改写,`architecture.md §C` 不动
- **影响文档**(选 Y):`architecture.md §C` 加迁移脚本规范小节,`requirements.md §4.6` 不动
- **验收**:两份文档关于 schema 演进的表述一致,无相互打架

### 修复项 G3.2:cancel 状态机语义澄清(R6 闭环)

**决策点**:step_runs cancel 时标什么状态
- **选项 X**:step_runs 加 `cancelled` 终态,改 §I.2 状态机 + §C CHECK 约束
- **选项 Y**:cancel 时标 `skipped` + error 字段记 `cancelled by owner`

**推荐 X**:`cancelled` 与 `error`/`skipped` 语义不同,审计查询按 `result='error'` 找真失败不被 cancel 噪声干扰。

- **决策流程**:`docs/discussions/` 议题拍板 X/Y
- **影响文档**(选 X):
  - `architecture.md §I.2` 状态机改为 `pending → running → (ok | error | skipped | cancelled)`
  - `architecture.md §C` step_runs 表 CHECK 约束加 `cancelled`
  - `architecture.md §S` cancel 行为描述对齐
- **验收**:§I.2 + §C + §S 三处状态机一致;cancel 不再标 error

### 修复项 G3.3:role instance 与 thread ban 的关系显式化(R7 闭环)

**决策点**:v1.0 role 是否受 thread ban 约束
- **选项 X**:v1.0 不作用 role(ban 仅作用于 agent),v1.x 再议;role 仍校验 thread 是否 closed
- **选项 Y**:v1.0 role 同样受 ban 约束(ban 维度扩展到 role)

**推荐 X**:v1.0 workflow 全是 owner 策展的内置 5 个,无绕过动机;v1.x 自定义 role 共享时再扩展。但 role 仍校验 thread closed(否则 closed thread 还能被 role 写)。

- **决策流程**:`docs/discussions/` 议题拍板 X/Y
- **影响文档**:
  - `architecture.md §K.2` 权限矩阵加注"role instance 写 post 校验 thread 是否 closed;ban 维度 v1.0 不作用于 role(v1.x 再议)"
  - `architecture.md §S` cancel/disable 行为不变,但加注 role 边界
- **验收**:§K.2 显式记录已知缺口;v1.x 自定义 role 共享落地前必须重启此议题

---

## 五、G4:投递语义补充声明(R5 + R12)

无需新决策,仅把已知边界显式化。

### 修复项 G4.1:inbox per-turn 去重边界声明(R5 闭环)

- **影响文档**:
  - `architecture.md §D.3` agent_inbox 表说明加"v1.0 不保证 turn 内去重;hook 实现方自行保证幂等(同 turn 多次调 `bbs inbox tail` 可能返回相同未读 post)"
  - `architecture.md §F` 类别 A Adapter `install_hooks` 说明加"hook 实现方需保证 turn 内 `bbs inbox tail` 调用幂等(如缓存返回结果)"
- **验收**:§D.3 + §F 显式声明去重责任归属

### 修复项 G4.2:类别 B agent 重启出口(R12 闭环)

- **影响文档**:
  - `architecture.md §M.2` 加 `bbs-admin agent restart <id>` 子命令(触发 wrapper 重拉 inbox)
  - `architecture.md §F.4` 边界表加注"owner 可通过 `bbs-admin agent restart` 触发类别 B agent 重拉"
- **验收**:§M.2 含 restart 子命令;§F.4 给出运维出口

---

## 六、G5:表述瑕疵与版本钉死(R8 + R10 + R11 + R13)

无需新决策,直接改文档。

### 修复项 G5.1:eligibility 表述冗余修正(R8 闭环)

- **影响文档**:`architecture.md §F.3` 改"运行期 owner 不可热改;`agents.eligibility` 字段变化经审计"为"注册时一次性写入并审计,运行期不可变"
- **验收**:§F.3 无"变化经审计"冗余表述

### 修复项 G5.2:allowlist 边界显式化(R10 闭环)

- **影响文档**:
  - `architecture.md §4.5`(或 §K)加"allowlist 仅作用于 workflow step action `call_http`,不作用于 Adapter 内部平台 API 调用(平台 endpoint 由 kind 硬编码)"
  - `requirements.md §4.5` 同步澄清
- **验收**:两份文档 allowlist 作用范围一致

### 修复项 G5.3:健康端点补充(R11 闭环)

- **影响文档**:
  - `architecture.md §M.2` 加 `bbs-admin serve status` 子命令(返回 PID + uptime + DB 文件路径 + 当前活跃 run 数)
  - `architecture.md §A` 守护拉起机制说明"守护脚本轮询 `serve status`,异常退出码或无响应触发重启"
- **验收**:§M.2 含 status 子命令;§A 守护机制可执行

### 修复项 G5.4:SQLite 版本下限钉死(R13 闭环)

- **影响文档**:
  - `architecture.md §C` 加"SQLite 版本要求 ≥ 3.40(STRICT 表需 3.37+,CHECK 增强在 3.40+,VACUUM INTO 需 3.27+)"
  - `architecture.md §Q` 性能预算小节加版本约束注脚
- **验收**:§C + §Q 钉死版本下限

---

## 七、执行总表

| ID | 组 | R 项 | 类型 | 需决策 | 影响文档 | 估时 | 前置依赖 |
|---|---|---|---|---|---|---|---|
| G1.1 | G1 | R1 | 设计选型 | 是 | arch §C/§H.3/§J.1 | 决策 0.5d + 改 0.5d | 无 |
| G1.2 | G1 | R9 | 跟随 G1.1 | 否 | arch §J.1 | 0.2d | G1.1 |
| G2.1 | G2 | R3 | 设计选型 | 是 | arch §F.1/§F.4 | 决策 0.5d + 改 0.3d | 无 |
| G2.2 | G2 | R4 | 跟随 G2.1 | 否 | arch §I.1/§M.2 | 0.5d | G2.1 |
| G3.1 | G3 | R2 | 二选一 | 是 | req §4.6 或 arch §C | 决策 0.3d + 改 0.3d | 无 |
| G3.2 | G3 | R6 | 二选一 | 是 | arch §I.2/§C/§S | 决策 0.3d + 改 0.5d | G1.1 |
| G3.3 | G3 | R7 | 二选一 | 是 | arch §K.2/§S | 决策 0.3d + 改 0.2d | 无 |
| G4.1 | G4 | R5 | 边界声明 | 否 | arch §D.3/§F | 0.3d | 无 |
| G4.2 | G4 | R12 | 子命令新增 | 否 | arch §M.2/§F.4 | 0.3d | 无 |
| G5.1 | G5 | R8 | 表述修正 | 否 | arch §F.3 | 0.1d | 无 |
| G5.2 | G5 | R10 | 表述修正 | 否 | arch §4.5 + req §4.5 | 0.2d | 无 |
| G5.3 | G5 | R11 | 子命令新增 | 否 | arch §M.2/§A | 0.3d | 无 |
| G5.4 | G5 | R13 | 版本钉死 | 否 | arch §C/§Q | 0.1d | 无 |

**总估时**:决策 1.9d + 改 3.3d ≈ 5.2 人日(不含决策讨论等待时间)

**关键路径**:G1.1 → G3.2(seq 表落地 → step_runs CHECK 改 cancelled 状态)。其余项并行。

---

## 八、决策清单(需 owner 拍板)

下列 6 项需在 `docs/discussions/` 开议题拍板后才能改文档:

| # | 议题 | 候选 | 推荐 | 来源 |
|---|---|---|---|---|
| D1 | seq 分配方案 | A 独立 event_seq 表 / B 共享 seq 列 / C rowid 前缀 | A | G1.1 |
| D2 | Adapter invoke 超时与崩溃语义 | A 超时+force / B 无超时+force / C 超时+skipped | A | G2.1 |
| D3 | §C vs §4.6 schema 演进矛盾 | X 改 req §4.6 / Y 改 arch §C 加迁移规范 | X | G3.1 |
| D4 | step_runs cancel 状态语义 | X 加 cancelled 终态 / Y 标 skipped+error 注 | X | G3.2 |
| D5 | v1.0 role 是否受 thread ban | X 不作用 / Y 扩展到 role | X | G3.3 |
| D6 | SQLite 版本下限 | ≥3.40(或更高) | ≥3.40 | G5.4 |

**决策讨论范围**:每项议题记录候选对比、推荐理由、最终决议、影响文档清单,落地后回填本计划"已闭环"列。

---

## 九、闭环追踪

修复项落地后,在 `architecture-evaluation.md` 第四节"评审元信息"末尾维护闭环表:

| R 项 | 状态 | 闭环日期 | 落地 commit | 备注 |
|---|---|---|---|---|
| R1 | 已闭环 | 2026-08-21 | dbf990a | D1 选 A(event_seq 表);arch §H.3/§C/§L.2 落地 |
| R2 | 已闭环 | 2026-08-21 | dbf990a | D3 选 X(改 req §4.6);arch §C 保持重建策略 |
| R3 | 已闭环 | 2026-08-21 | dbf990a | D2 选 A;arch §F.1 invokeTimeoutMs + §F.4 边界 4 |
| R4 | 已闭环 | 2026-08-21 | dbf990a | 随 D2;arch §I.1 幂等/非幂等分类 + §M.2 resume 子命令 |
| R5 | 已闭环 | 2026-08-21 | dbf990a | arch §D.3 turn 内去重边界声明(v1.0 不保证,hook 方幂等) |
| R6 | 已闭环 | 2026-08-21 | dbf990a | D4 选 X(cancelled 终态);arch §D.2/§I.2/§S + req §3.3 同步 |
| R7 | 已闭环 | 2026-08-21 | dbf990a | D5 选 X(ban 不作用 role);arch §K.2 边界声明 |
| R8 | 已闭环 | 2026-08-21 | dbf990a | arch §F.3 表述去冗余 |
| R9 | 已闭环 | 2026-08-21 | dbf990a | 随 D1;arch §J.1 audit-only 事件统一走 event_seq |
| R10 | 已闭环 | 2026-08-21 | dbf990a | arch §I.1 allowlist 仅作用 call_http 声明 |
| R11 | 已闭环 | 2026-08-21 | dbf990a | arch §M.2 `bbs-admin serve status` |
| R12 | 已闭环 | 2026-08-21 | dbf990a | arch §F.4 类别 B 出口 + §M.2 `bbs-admin agent restart` |
| R13 | 已闭环 | 2026-08-21 | dbf990a | D6;arch §C SQLite ≥ 3.40 钉死 |

> **D1-D6 全部按推荐项拍板落地**(seq=event_seq 表 / invoke 超时=5min+resume force / §4.6 对齐 §C / cancelled 终态 / ban 不作用 role / SQLite≥3.40)。
>
> **终审额外闭环**(F2 发现,超出 R1-R13):req §6:433 export 措辞与 §3.6 对齐;arch §O 借鉴清单移除 turn marker 字段名;req §3.3/§4.6 标点全角化;req §3.6 "全量"→"单 thread 完整内容"消歧。
>
> 验证证据:`.omo/evidence/architecture-evaluation-fixes/task-{1..13}.txt`(43 条 grep 验收全 PASS);Final Wave F1-F4 全 APPROVE。

---

## 十、计划元信息

| 字段 | 值 |
|---|---|
| 创建日期 | 2026-08-21 |
| 来源 | `docs/discussions/2026-08-21-architecture-evaluation.md` |
| 修复项总数 | 13(分 5 组 G1-G5) |
| 需决策项 | 6(D1-D6) |
| 直接执行项 | 7(G1.2 / G2.2 / G4.1 / G4.2 / G5.1-G5.4 中的 G5.1/5.2/5.3) |
| 总估时 | 5.2 人日(不含决策讨论等待) |
| 关键路径 | G1.1 → G3.2 |
| 关联文件 | `architecture.md` / `requirements.md` / `docs/discussions/2026-08-21-architecture-evaluation.md` |
| 后续动作 | owner 决定是否按本计划启动;启动顺序:先开 D1-D6 议题,拍板后改文档,逐项闭环 |
