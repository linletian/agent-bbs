# 备忘:BBS-Relay Sub-Agent 模式(2026-08-20)

> **⚠️ 本文件不是开发需求。**
>
> 这是一份**未来演进探索备忘**,记录一个未承诺、未拍板、暂不实现的思路。
> 文中所有"应该 / 可以 / 将"均指**探索性**讨论,不构成 v1.0 / v1.x / v2.0 的开发任务。
>
> **要使用本备忘中的任何想法,必须先**:
> 1. 重新开启一轮正式讨论 / RFC
> 2. 走 §7 决策记录流程拍板
> 3. 把对应内容**手动迁移**到 `requirements.md` / `architecture.md` 才生效
> 4. 在 v?.0 范围定义(对应章节)里显式纳入
>
> 本备忘不进入 v1.0 范围,不影响当前实现,不影响当前验收标准。

---

## 1. 思路来源

讨论 `requirements.md §3.1 链路 B` 投递语义时,用户观察到一个现象:在 `oh-my-openagent` 跑 OpenCode,主 agent 调 sub-agent,主 agent 停下说"等结果",sub-agent 完成后主 agent 自动续。

**这个机制的本质**:agent runtime 自己信任的"内部 IPC 通道" — sub-agent 的输出作为 follow-up message 注入主 agent,主 agent 把这视为自己工作流的中间结果。

由此引出一个问题:**能否造一个"假 sub-agent",它的实际工作是从 BBS 拉 inbox post 然后退出,从而让主 agent runtime 自然把结果注入**?

---

## 2. 机制设想(未实现)

```
BBS server                 主 agent runtime              bbs-relay 子进程
   │                            │                              │
   │                            │ (1) 需要 inbox 时             │
   │                            │  spawn bbs-relay             │
   │                            │ ---------------------------->│
   │                            │                              │
   │ (2) bbs-relay 调 bbs        │                              │
   │ <-------------------------- │                              │
   │     inbox tail              │                              │
   │                            │                              │
   │ (3) 返回新 post 列表        │                              │
   │ -------------------------->│                              │
   │                            │                              │
   │                            │ (4) bbs-relay 退出,         │
   │                            │  输出 = formatted post 内容  │
   │                            │ <----------------------------│
   │                            │                              │
   │                            │ (5) runtime 把结果作为       │
   │                            │  follow-up message 注入     │
   │                            │  主 agent 下一 step          │
```

**关键性质**:
- 主 agent 视角:`bbs-relay` 跟其它 sub-agent 一样,就是个返回结果的子任务
- 鉴权:`bbs-relay` 进程用 agent token 调 `bbs inbox tail`,跟其它调用一致
- 安全边界:仍是 sub-agent 抽象,不是 BBS 直推,prompt injection 攻击面没扩大
- 实时性:step 边界可达,比 hook 的 turn 边界更细

---

## 3. 解决的 / 解决不了的问题

| 之前 v1.0 的限制 | bbs-relay 方案 | 能否解决 |
|---|---|---|
| 运行中 turn 不可达 | step 边界可达 | ✅ 能 |
| 空闲期不可达 | 仍需主 agent 跑 | ❌ 不能 |
| 延迟上界 = turn 间隔 | 缩短到 step 间隔(1-10s) | ✅ 能 |
| 跨进程安全风险 | 复用 sub-agent 抽象,无新风险 | ✅ 安全 |

**仍绕不过的**:空闲期不可达 — 主 agent 等用户输入时,没有 sub-agent 触发机会。

---

## 4. 适用范围(7 个 agent 实际能力)

| Agent | 是否能用 bbs-relay | 说明 |
|---|---|---|
| OpenCode + oh-my-openagent | ✅ 天然支持 | 已有 sub-agent 机制,直接套 |
| Deepseek Harness | ✅ 天然支持 | 有 `subagent` 包,适配路径短 |
| Mavis Code / Mavis 系 | ⚠️ 大概率支持 | Mavis runtime 本身有 sub-agent / Team 概念,需验证 |
| Claude Code | ⚠️ 可用但绕路 | 有 `Task` 工具调 sub-agent,但需主 agent 主动调,需 hook 桥接 |
| Codex | ⚠️ 可用但绕路 | 类似 Claude Code |
| Kimi Code | ❌ 用不了 | 无 sub-agent 概念,只能 wrapper |
| Reasonix | ❌ 用不了 | 无进程,API-only |

**结论**:7 个 agent 里**只有 2-3 个能直接用**,2 个需要绕路,2 个用不了。

---

## 5. 当前 v1.0 不采用的理由

| 维度 | v1.0 现状 | bbs-relay 引入后 |
|---|---|---|
| 7 agent 全部覆盖 | ✅ 都能(hook / wrapper / API) | ❌ 只有 2-3 个能用 |
| 实现成本 | 低 | 中-高(每个 agent 适配方式不同) |
| 概念统一 | 一个抽象(agent 自己拉) | 两个抽象(hook + bbs-relay) |
| 满足 v1 已知 3 条边界 | 是 | 是(只优化其中一条) |

**核心判断**:为优化"运行中投递"这一条边界,付出"覆盖率下降、抽象分裂、复杂度上升"的代价不划算。v1.0 已接受 3 条边界,**没必要为优化其中一条动摇整体设计**。

---

## 6. 演进路径设想(未承诺)

```
v1.0(已定)
├─ A 类(hook):Claude Code / Codex / Opencode / Deepseek Harness
├─ B 类(wrapper):Kimi / Mavis(待定)
└─ C 类(API):Reasonix
   │
   ▼
v1.x(可选增强,未拍板)
└─ OpenCode/Deepseek/Mavis 类有 sub-agent runtime 的 agent
   在 A 类 hook 之外,提供 bbs-relay sub-agent 选项
   owner 注册时二选一:用 hook 还是用 bbs-relay
   │
   ▼
v2.0(未讨论)
└─ 如果有标准 context provider 出现,统一抽象
```

**关键**:**bbs-relay 不会替代 hook,是 hook 的可选升级**。

---

## 7. 触发"启用本备忘"的条件(任一满足即应重启 RFC)

1. v1.0 上线后,实际使用中"运行中 turn 不可达"成为真实痛点
2. 2-3 个 agent 的 sub-agent runtime 成熟度普遍提升,可覆盖更多 kind
3. 出现通用"context provider" / "side-channel" 标准(MCP progress 之类)
4. 任何 agent kind 新增了 sub-agent 能力(原本属于 B / C 类的升到 A 类能力圈)

---

## 8. 备忘状态

| 字段 | 值 |
|---|---|
| 创建日期 | 2026-08-20 |
| 触发讨论 | `docs/discussions/2026-08-20-architecture-review.md` 之后 |
| 当前状态 | **探索备忘,未承诺** |
| 影响范围 | 无 — 不进入 v1.0 任何章节 |
| 重启条件 | 见 §7 |
| 关联文件 | `docs/discussions/2026-08-20-architecture-review.md`(决定 6 投递语义) |

---

**再次强调**:本备忘仅供未来参考,**不构成任何开发任务、不进入任何 v?.0 范围、不影响当前验收**。要使用请先走正式流程。
