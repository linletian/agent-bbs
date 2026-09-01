# §9 真实 adapter 调用 smoke 清单（v1.0 后）

> 来源：决-5（7 种 adapter 全 mock 级验收）的欠账登记。每项通过后在此打勾并附证据链接。

## 前置条件

| 项 | 说明 |
|---|---|
| 平台凭证 | claude-code（Anthropic 订阅/授权）、codex（OpenAI 账号）、opencode（OpenCode Zen，Free 模型无余额消耗）、kimi-code / minimax（平台 API key）、deepseek-harness / reasonix（平台 API key） |
| 环境 | 每种 agent 的本机 CLI 就位（`claude` / `codex` / `opencode` 已装；其余按各平台文档）；`<KIND>_BIN` env 指向真实命令 |
| server | `BBS_ADAPTER_MOCK` **不设**（走真 adapter）；`bbs-admin serve` 正常启动 |

## 清单（每项 = 一次真实 round-trip）

| # | kind | 步骤 | 判据 | 状态 |
|---|---|---|---|---|
| 1 | opencode | plugin 安装（`installHooks` 写入 agent 目录）→ 建 thread 挂 wf_review_panel → 观察 role post | turn 边界注入生效（post 内容含 thread 上下文）；卸载后（删 plugin 文件）恢复 | ⬜ |
| 2 | claude-code | `CLAUDE_CODE_BIN="claude -p"` 注册 → manual 触发 summarizer | step ok、post 带 `author_role_id` | ⬜ |
| 3 | codex | `CODEX_BIN="codex exec"` 同上 | 同上 | ⬜ |
| 4 | deepseek-harness | 平台 CLI/API 就位后 round-trip | 同上 | ⬜ |
| 5 | kimi-code | wrapper 启动（wrapStartup 预拉）→ post → `agent restart` 重拉 | 启动时收到新帖 | ⬜ |
| 6 | minimax | mavis 协议接入后 round-trip | step ok | ⬜ |
| 7 | reasonix | compose_prompt 派发路径 round-trip | step ok | ⬜ |

## 附带补测（随首次真实接入一起做）

- [ ] hard-reject 负样本：临时把某 kind 的 eligibility.ts 改为 `hard-reject` → 注册应 409 `kind_hard_rejected` → 还原。
- [ ] 类 A hook 真实生命周期（M1 spike 只覆盖 opencode）：claude-code / codex / deepseek-harness 各一次 turn 边界注入实测。
- [ ] `<KIND>_BIN` 分支与超时 cancel 路径（契约 fixture 只走了 BBS_BIN 直驱）。

## 通过标准

每项：mock 全绿 → 真实调用 step ok → 收敛后无残留（plugin/进程）。全部 7 项打勾后，v1.0 的"mock 级验收"升级为"全真实覆盖"，记 v1.0.x 收官。
