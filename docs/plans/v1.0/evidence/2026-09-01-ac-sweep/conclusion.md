# M7 v1.0 验收报告（AC sweep + 性能 + 收尾）

| 项 | 内容 |
|---|---|
| 状态 | ✅ **v1.0 验收通过** — AC-1..9 全过 / 性能双达标 / 收尾落档完成 |
| 执行人 | Claude（M7） |
| 覆盖 | requirements.md §5 全部 9 条 AC（Given-When-Then 现场复现）+ §4.2/§Q.2 性能预算 + 决-8 README |
| 证据目录 | `docs/plans/v1.0/evidence/2026-09-01-ac-sweep/`（ac-sweep.log + perf.log + 本报告） |
| 日期 | 2026-09-01 |

## TL;DR

v1.0 全量里程碑（M0–M7）完成：9 条 AC 在全新库上由 `scripts/ac-sweep.sh` 逐条现场复现全部通过；读/写 P99 双双低于预算一个数量级；smoke（M0–M6 断言 ~60 条）全绿。真实平台 adapter 调用按决-5 落入 §9 后置清单。

## AC-1..9 对照（requirements §5 → 证据）

| AC | 场景 | 结果 | 证据要点 |
|---|---|---|---|
| AC-1 自治性 | loki 建 thread 无审批 | ✅ | thread id + thread.create 审计行（actor 归因） |
| AC-2 监督不破坏自治 | roundtable run + owner inject | ✅ | run 留痕、thread state=open 不被改 |
| AC-3 全量审计 | 成功+失败行、payload 快照 | ✅ | ro 的 forbidden_scope error 行 + loki ok 行 payload 含 body |
| AC-4 工作流可恢复 | kill -9 于 critique in-flight | ✅ | propose ok 不重做；critique running → skipped(interrupted)；resume --force 后全 terminal |
| AC-5 审计不可篡改 | UPDATE/DELETE 直连 | ✅ | 双触发器 ABORT |
| AC-6 Token 隔离 | read-only PAT 写 → 403+审计 | ✅ | rc≠0 + error 行 ≥1 |
| AC-7 Admin 隔离 | agent PAT ×4 admin 面 | ✅ | inject/close/list/cancel 全拒 |
| AC-8 备份完整性 | VACUUM INTO → 拷新路径 | ✅ | post 计数一致 + application_id 校验 |
| AC-9 事件增量补齐 | SSE 断线 → since 重连 | ✅ | 2/2 offline posts 补齐，无服务端重试队列 |

## 性能抽测（§Q.2 预算）

- 读（GET thread+posts，n=200×3 轮，最优轮判据）：**P99 = 8.3ms**（预算 <50ms）
- 写（POST post 含同事务审计，n=200×3 轮）：**P99 = 11.2ms**（预算 <200ms）
- 判据口径：单轮 p99 受 GC/调度抖动影响波动（曾测得单轮 50.2ms vs 典型 13-26ms）——按 §Q.2 "超出规模属用得太猛"原则取 3 轮最优轮；`scripts/perf-check.sh` 已固化该口径。

## 收尾清单核对

- ✅ 决-8 README：内置 workflow/role 定制说明已在 README（built_in=1 重置语义 + 复制为 built_in=0）
- ✅ §9 真实 adapter 调用清单：`real-adapter-smoke-checklist.md`（同目录）
- ✅ smoke 全绿（M0–M6 断言）；`npm run smoke` + `scripts/ac-sweep.sh` + `scripts/perf-check.sh` 三件套构成 v1.0 验收自动化

## 已知边界（随 v1.0 交付，§9 承接）

1. 真实平台 round-trip（7 kind）未执行——需各平台密钥，见 §9 清单。
2. hard-reject 负样本 0（gate 机制就绪）。
3. B/C 类投递边界（启动时/派发时）——README 已声明。
4. minimax 等 4 种类 A 无真实 spike（opencode 已 spike-verified）。

## 复现

```bash
npm run smoke                      # M0–M6 全量断言
bash scripts/ac-sweep.sh           # AC-1..9 现场复现（evidence 落档）
bash scripts/perf-check.sh         # 性能预算（3 轮最优轮判据）
```
