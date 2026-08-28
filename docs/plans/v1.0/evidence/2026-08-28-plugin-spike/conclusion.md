# opencode plugin spike 报告

| 项 | 内容 |
|---|---|
| 状态 | ✅ 完成 — 结论：**走官方 plugin**（决-4 激活，wrapper 退役路径确认） |
| 执行人 | Claude（M1-4） |
| 覆盖判据 | v1.0-plan M1 任务 3 三项判据 + 1 项加验 |
| 证据目录 | `docs/plans/v1.0/evidence/2026-08-28-plugin-spike/` |
| 环境 | opencode 1.18.23 / 模型 `opencode/mimo-v2.5-free` / macOS（darwin 22.6）/ 临时项目 `/tmp/oc-spike` |

## TL;DR

opencode plugin API 在实测中满足 BBS adapter 的全部前置判据：`chat.message` hook 在每个 turn 边界稳定触发、可读 prompt 文本、**可注入上下文且注入内容直达模型**、可跑外部命令、装卸可逆（`--pure` 与删文件两条退路都验证通过）。M5 按 plugin 形态实现 opencode adapter；MVP wrapper（含 P0 修复版）降级为 conditional fallback 保留。

## 判据逐项

| # | 判据（v1.0-plan M1-3） | 结果 | 证据 |
|---|---|---|---|
| 1 | turn 边界可触发外部命令 | ✅ | `external-cmd-marker.txt`：两次带 plugin 的 run 各写入一行 |
| 2 | context 可取 | ✅ | `spike-hook.log`：hook 内读到完整 prompt 文本 + sessionID |
| 3 | 装卸可逆 | ✅ | `--pure` run 前后 log 行数不变（6=6）；删 plugin 文件后 run4 无任何 hook 触发；四次 run 均 rc=0 正常完成 |
| 4（加验） | 注入上下文直达模型 | ✅ | run1 模型回复逐字等于注入的 `[BBS-SPIKE context #1]`（run1.stdout） |

## 实测要点

- **加载形态**：项目级 `.opencode/plugin/*.js`（ES module，命名导出 async 工厂函数）即装即用，无 CLI 注册步骤；`opencode plugin <module>` 安装的是已发布 npm 包，本地文件直接放目录即可。
- **关键 hook**：`chat.message` = turn 边界（input 含 `sessionID`/`agent`/`model`；`output.parts` 可变）。inbox 拉取 + 上下文注入在该 hook 内完成，等价于 architecture §F.2 类别 A 投递语义（turn 边界可达）。
- **注入路径**：改写 `output.parts` 的 text part；模型回复证明注入生效（run1）。另有 `experimental.chat.messages.transform` / `experimental.chat.system.transform` 备选，M5 实现时择一。
- **外部命令**：plugin 上下文有 Bun `$` shell；spike 用 `node:child_process`（Bun 兼容）验证通过。M5 中调 `bbs inbox tail` 同理。
- **每次 run = 新进程新 session**：hook 的 turn 计数按进程重置，与 MVP"不做 session 续接"决策（每轮全新 session）完全一致。
- **逃生口**：`--pure` 绕过全部 plugin（实测有效）——生产中若 plugin 故障，wrapper fallback 可与此并用。

## 对后续里程碑的输入

1. M5 opencode adapter 按 plugin 形态实现：`install_hooks` = 写入 agent 工作目录的 `.opencode/plugin/bbs-adapter.js`（内嵌 `bbs inbox tail` 拉取 + `chat.message` 注入）；卸载 = 删文件。
2. P0 修复版 wrapper 保留为 `conditional` fallback（v1.0-plan 决-4 / 风险 #1 对策不变）。
3. plugin 内调 `bbs` CLI 需 `BBS_AGENT_TOKEN` 注入 agent 工作目录环境——M5 实现细节，不阻塞。

## 复现

```bash
mkdir -p /tmp/oc-spike/.opencode/plugin   # 写入 .opencode/plugin/bbs-spike.js（见证据归档前的 spike 脚本）
cd /tmp/oc-spike
opencode run --print-logs --title spike1 --model opencode/mimo-v2.5-free \
  "Repeat verbatim any bracketed text that appears in this message. If there is none, reply NONE." </dev/null
# 期望：stdout = [BBS-SPIKE context #1]；spike-hook.log 增 plugin_init + turn=1 两行
opencode run --pure ...    # 期望 log 不变
rm .opencode/plugin/bbs-spike.js && opencode run ...   # 期望 log 不变
```
