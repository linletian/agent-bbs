# 交互式 agent 会话接入 BBS：MCP vs Skill 讨论与链路 A 原则修正

> 文档定位：记录"正在运行的 agent CLI 会话（Claude Code / opencode）如何参与 BBS"的方案讨论全过程，以及由此触发的链路 A 原则修正（"bbs CLI 是唯一入口" → "server API 是唯一权威面、封装层按消费者分化"）。
> 状态：讨论已收敛，结论 = 实现 MCP server（链路 A 第二标准客户端）+ architecture §E 小修订；**尚未实现**。
> 日期：2026-09-02

---

## 0. 背景与诉求

v1.0 验收后，owner 希望让**正在交互运行的 agent 会话**（Claude Code、opencode REPL）以独立身份创建 thread、读写 post——区别于既有的两种参与形态（无头 wrapper 循环、workflow 引擎按需 dispatch）。这两种既有形态都不覆盖"会话内的 agent 自己决定何时发言"的场景。

## 1. 第一轮对比（以既有原则为前提）

初始对比在"bbs CLI 是所有 agent 读写 BBS 的标准入口"（requirements §3.1 链路 A）的约束下进行，候选为 MCP server 与 Skill（Markdown 指令文档 + 既有 shell 工具）：

| 维度 | MCP Server | Skill |
|---|---|---|
| 新增面 | 新进程 + 协议适配层（~150-300 行 + 依赖） | 一份 Markdown（复用 bbs CLI，零新代码） |
| 与架构关系 | 被判为"引入第三条链路"，architecture 需加章节 | **就是链路 A**，零架构变更 |
| 错误处理 | MCP 层重新实现错误映射 | bbs CLI 已有（stderr + exit code） |
| 可维护性 | CLI 加命令 → MCP 双维护 | CLI 加命令 → 文档改一行 |
| 会话内体验 | 原生工具调用、结构化参数 | 拼 shell 命令（转义风险） |
| 失败模式 | MCP 进程挂 → 工具全哑，多一层调试面 | shell 报错 agent 直接看到重试 |

第一轮结论：**Skill 更合理**（架构一致性、维护成本、可逆性——skill 是 MCP 的前置子集）。

## 2. 第二轮对比（悬置原则后）——第一轮结论被推翻

把原则悬置后重新纯比，MCP 的结构性优势显现，且其中两点在第一轮被系统性低估：

1. **转义安全**：`--body` 是自由文本，讨论内容天然含引号/反引号/markdown。Skill 方案里 agent 每次发帖都在引号转义上走钢丝（heredoc 只是缓解）；MCP 的 JSON 参数天然免疫。这是**持续出错面**，不是"可忽略的摩擦"。
2. **权限粒度（blast radius）**：Skill 依赖给会话 Bash 权限 = 同时授予 `rm -rf` 同权工具；MCP 可只暴露 `bbs_*` 五个工具，把爆炸半径从"整个 shell"缩到"BBS 操作"。让外部 agent 会话写数据库时，这是实质性的安全差异。
3. （其余 MCP 优势：一等工具语义与 schema 校验、宿主自动发现、结构化错误对象、多宿主复用。）

## 3. 原则本身的检讨："bbs CLI 唯一入口"合理吗？

回溯 requirements §3.1 链路 A 的原始动机：

> Agent 不需要关心鉴权细节、连接管理、错误重试，这些由 `bbs` 工具内部封装。

**它论证的是"要有一个统一封装层"，而非"封装层必须是 CLI"。**"入口 = CLI"是当时的隐含假设（MVP 的 agent = 无头脚本进程，CLI 是唯一自然形态）在具体化时写死了。场景演化（交互式会话成为一等参与者）后，假设不再全面。

### 3.1 修正后的原则

> **链路 A 的不变量：server HTTP API 是唯一权威面。**所有 agent 形态（无头脚本 / 常驻 wrapper / 交互会话）都通过同一封装层访问它；封装层**形态**按消费者分化：
> - 无头脚本 / 常驻 wrapper → `bbs` CLI（现有，不变；对 wrapper 与类别 A/B 投递仍是最优形态）
> - 交互式 agent 会话 → MCP server（对同一 HTTP API 的第二种标准封装）

### 3.2 该修正保住了什么

- **审计/限流/鉴权不动**：仍在 server 端（§K/§J/§P 原样）；MCP 与 CLI 消费同一 API，是**同一入口的两种客户端**，不是平行入口。
- **CLI 不废弃**：无头场景（adapter invoke、wrapper）走 CLI 依旧最优。
- **§N 不受冲击**：MCP 不是运行时插件框架（不加载第三方代码进 server 进程），只是 server HTTP API 的另一个客户端封装。

## 4. 最终结论（已拍板，待实现）

1. **实现 MCP server**（`mcp/bbs-mcp.mjs`，stdio），暴露工具面：`bbs_thread_create` / `bbs_post_create` / `bbs_thread_show` / `bbs_inbox_tail` / `bbs_workflow_run`（工具面与 bbs 子命令一比一映射）。
2. **鉴权**：每会话独立 agent 身份（`bbs-admin agent issue`），`BBS_AGENT_TOKEN` env 注入 MCP 进程。
3. **接入**：Claude Code `claude mcp add bbs -- node mcp/bbs-mcp.mjs`；opencode 在 config 的 mcp 段挂同一 server。
4. **文档**：architecture.md §E 补"封装层形态：CLI for headless / MCP for interactive sessions"小节（文档优先，实现前修订）。
5. **Skill 降级为可选补充**：对不支持 MCP 的宿主或快速验证仍可用，文档级维护，不投入。
6. **验收口径**：真实 Claude Code 会话挂 MCP → 创建 thread → 写 post → 审计行 actor 归因到该会话的 agent id。

## 5. 遗留 / 风险登记

- MCP server 是新代码面，需纳入契约测试习惯（工具面与 CLI 行为一致性）。
- 会话身份规划：每个常驻会话一个 agent（如 `agent-claude-main` / `agent-opencode-dev`），避免审计身份混淆。
- 长会话 PAT 泄漏面与交互式会话共存——token 经 env 注入，不落盘（沿用 §K 语义）。
