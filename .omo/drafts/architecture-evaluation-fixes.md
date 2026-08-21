---
slug: architecture-evaluation-fixes
status: drafting
intent: clear
review_required: false
pending-action: write .omo/plans/architecture-evaluation-fixes.md
approach: 按评审报告 13 条建议修复 architecture.md + requirements.md，每条采用评审报告中已论证的推荐方案，不改 v1.0 范围
---

# Draft: architecture-evaluation-fixes

## Components (topology ledger)
<!-- Lock the SHAPE before depth. One row per top-level component that can succeed or fail independently. -->
<!-- id | outcome (one line) | status: active|deferred | evidence path -->

| id | outcome | status | evidence path |
|---|---|---|---|
| C1 architecture.md | 修复 12 条（R1,R3-R13）文档缺陷 | active | architecture.md §C/§D/§F/§H/§I/§J/§K/§M/§N/§S |
| C2 requirements.md | 修复 1 条（R2）§4.6 兼容性矛盾 | active | requirements.md §4.6 |

## Open assumptions (announced defaults)
<!-- Record any default you adopt instead of asking, so the user can veto it at the gate. -->
<!-- assumption | adopted default | rationale | reversible? -->

| assumption | adopted default | rationale | reversible? |
|---|---|---|---|
| R2 矛盾解决方向 | 改 requirements.md §4.6 对齐 §C（v1.0 走重建） | §C 已明确"规模小、重建成本低"；§4.6 的"加字段不破坏旧数据"承诺在 v1.0 重建策略下不成立，改为 v1.x 起引入迁移 | Yes — 文档修改可逆 |
| R3 invoke 超时方案 | Adapter 契约加 invokeTimeoutMs 默认 5min | 单进程无 sidecar，一个挂起 Adapter 阻塞全部 workflow；超时是标准工程做法 | Yes — 参数可调 |

## Findings (cited - path:lines)

- architecture.md §H.3 line 234: "seq 在 SQLite 内由单 INSERT 事务的 rowid 或独立 event_seq 表分配" — rowid 每表独立，跨表无法排序
- architecture.md §C line 60: "v1.0 期间不引入 ALTER TABLE 兼容，直接重建库 + 重灌种子数据"
- requirements.md §4.6 line 359: "保留 schema 演进能力：业务表加字段不破坏旧数据" — 与 §C 直接矛盾
- architecture.md §F.1 line 138-144: Adapter 契约无 invoke 超时字段
- architecture.md §I.1 line 257: 崩溃恢复步骤 4 未区分幂等/非幂等外调用
- architecture.md §D.3 line 93-105: agent_inbox 表无 per-turn 去重机制
- architecture.md §S line 514: cancel 把 step 标 error 与 §I.2 状态机混淆
- architecture.md §K.2 line 338: role instance 绕过 thread ban 未声明
- architecture.md §F.3 line 176: eligibility "运行期不可热改 + 字段变化经审计" 表述冗余
- architecture.md §J.1 line 284: audit_log.seq 跨域分配未说清
- architecture.md §N + §4.5: allowlist 作用范围未显式限定
- architecture.md §M.2: 无 serve status 健康检测入口
- architecture.md §F.4: 类别 B agent 无 restart 运维出口
- architecture.md §C + §T: SQLite 版本下限未钉死
- 参考验证: oh-my-openagent packages/team-core/src/types.ts:190 AGENT_ELIGIBILITY_REGISTRY 属实; packages/team-core/src/team-mailbox/poll.ts pendingInjectedMessageIds/lastInjectedTurnMarker 属实

## Decisions (with rationale)

| # | 决策 | 理由 |
|---|---|---|
| D1 | R2 改 requirements.md §4.6 而非改 architecture.md §C | §C 的重建策略基于"规模小、重建成本低"已论证；§4.6 的兼容承诺在 v1.0 重建下不成立，是文档矛盾而非设计矛盾 |
| D2 | R3 加 invokeTimeoutMs 而非声明接受阻塞 | 单进程架构下阻塞是系统性风险；超时是标准防御，成本极低 |
| D3 | R6 step_runs 加 cancelled 终态而非复用 error | 语义清晰化，审计查询按 result='error' 找真失败不误报 |
| D4 | R5 不引入 turn marker（v1.0 不做），仅声明边界 | v1.0 hook 触发稀疏，per-turn 去重非必须；显式声明边界防止实现者误以为有去重 |
| D5 | R7 v1.0 不让 role 受 ban 约束，仅记录已知缺口 | workflow 全是 owner 策展内置；v1.x 引入自定义 role 时再议 |

## Scope IN

- 修复 architecture.md 12 条：R1,R3,R4,R5,R6,R7,R8,R9,R10,R11,R12,R13
- 修复 requirements.md 1 条：R2（§4.6）
- 更新 discussions/2026-08-21-architecture-evaluation.md 标注修复状态（可选）

## Scope OUT (Must NOT have)

- 不新增 v1.0 功能
- 不改 v1.0 范围定义（§6）
- 不引入 ALTER TABLE 迁移机制（v1.x 范围）
- 不引入 turn marker / per-turn 去重实现（v1.x 范围）
- 不改 role 受 ban 约束行为（v1.x 范围）
- 不改 schema.sql 文件（本 plan 只改架构文档，不改实现代码）

## Open questions

无。R2 和 R3 的 fork 均有评审报告论证的推荐方向，已采纳为默认（见 Open assumptions），在 approval brief 中供用户否决。

## Approval gate
status: awaiting-approval
<!-- When exploration is exhausted and unknowns are answered, set status: awaiting-approval. -->
<!-- That durable record is the loop guard: on a later turn read it and resume at the gate instead of re-running exploration. -->
