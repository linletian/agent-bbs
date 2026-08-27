# opencode run headless 不可用 — MVP wrapper 路径故障分析

| 项 | 值 |
|---|---|
| 状态 | **根因已修正，adapter CLI 层已跑通**（见"实测补充"：非 headless bug，是 title 小模型区域封锁 + big-pickle 端点故障两层叠加）。默认模型已切 `opencode/mimo-v2.5-free` 并实测可用；剩余为 wrapper 集成层验证清单（文末表） |
| 严重度 | **P1**（MVP 验收阻塞项） |
| 发现时间 | 2026-08-27 |
| 报告人 | Mavis（root session `mvs_bc6a0bfe30ae4e0e8fa65ad5a6526ed7`） |
| 关联文档 | `docs/plans/mvp/mvp-plan.md` §2.1 决策 1、§3.1 D4、§3.3 偏差 #1、M3 任务 3 |
| 关联代码 | `adapters/opencode/wrapper.ts:193-215`（`invokeOpencode`） |

---

## TL;DR

**`opencode run` 子命令本身无缺陷**。"headless 卡死"的真实根因是两层上游故障叠加：

1. 每次 `run` 自动执行的 title 生成小模型调用（GPT 系 `gpt-5.4-nano`）被区域封锁 403；
2. big-pickle 主模型调用报 `Endpoint is unavailable`，CLI 静默重试至超时。

CLI 默认不打印任何日志、也不退出，形成"卡死"假象。原始假设（"headless 实现有缺陷"）已被 DEBUG 日志实测推翻，证据链见"实测补充与根因修正"，原文各节保留作为排查过程记录。

**解法**：默认模型切 `opencode/mimo-v2.5-free`（Zen 路由、非 GPT 家族故不受 #1 影响、自身端点健康不受 #2 影响；用户指定，实测端到端 rc=0 出回复）；wrapper 恒定注入 `--print-logs`（消除 stderr 盲区）与动态 `--title`（跳过 title 小模型调用）。

**当前状态**：CLI 层验证全部通过；wrapper 集成层验证清单见文末表（部分待跑）。

<details>
<summary>历史 TL;DR（已被推翻的原文）</summary>

**`opencode CLI 1.18.23` 的 `opencode run` 子命令在 headless one-shot 调用下行为异常**——无论是否带 `--format json`、是否带 `--model`、是否带 message，进程都不会在合理时间内退出，导致 `wrapper.ts` 的 `invokeOpencode` 必然超时回 null，MVP adapter 路径实际不可用。

**用户 TUI 中同一 provider/model 正常（1s 内回复）**——证明模型层、key、网络层都没问题，问题完全在 `opencode run` 这条 CLI 路径的 headless 实现上。
</details>

**`scripts/smoke.sh`（BSS 服务层冒烟）即使 ALL PASS 也不能证明 MVP 业务流完整**——它根本不覆盖 adapter 路径。MVP 完整业务流是 4 段链路：agent 自治（链路 A） + **LLM 思考回帖（adapter）** + owner 监督（链路 B） + audit 追溯。~~当前第 2 段直接断~~ → 已修复至 CLI 层可用，集成层待验。

---

## 复现命令（精确可重复）

```bash
# 1. 确认 CLI 版本
opencode --version
# 期望：1.18.23（实测一致）

# 2. 触发故障（任意一种都会卡死）
opencode run --model opencode/big-pickle "ping"
opencode run --model opencode/big-pickle --format json "ping"
opencode run --model opencode/big-pickle  # 不带 message

# 期望：进程不退出，stdout 仅有 banner 行（default 模式）或完全空白（json 模式），
#      stderr 全程空，无任何错误信息透出
```

---

## 实测结果（按时间顺序）

### 第 1 次（2 分钟超时，被 stop）

```bash
opencode run --model opencode/big-pickle "ping" 2>&1; echo "---RC=$?---"
```

| 项 | 现象 |
|---|---|
| 时长 | 2 分钟，被手动 stop |
| stdout（25s 后内容） | `[0m\n> Sisyphus - ultraworker · big-pickle[0m\n` |
| stderr | 全程空 |
| 模型回复 | 未到达 |

### 第 2 次（5 分钟超时，被 stop，应用户要求延长）

| 项 | 现象 |
|---|---|
| 时长 | 5 分钟 |
| stdout | 与第 1 次完全相同（banner 行出现后再无新内容） |
| 结论 | 不是延迟问题，是不通 |

### 第 3 次（验证 provider 字符串 `opencode` 写法是否合法）

```bash
opencode models opencode            # 接受 → 返回 opencode/* 列表
opencode models "OpenCode Zen"     # 拒绝 → Error: Provider not found: OpenCode Zen
```

**结论**：`opencode` 是合法 CLI slug，对应 `OpenCode Zen`；`OpenCode Zen` 人类可读名不能用作 `--model` 的 provider 部分。**wrapper.ts:28 写法本身正确**。

### 第 4 次（读 `~/.local/share/opencode/auth.json`，验证 key 状态）

```bash
cat ~/.local/share/opencode/auth.json
```

关键事实：
- `opencode` 和 `opencode-go` **共用同一把 key**（前缀 `sk-enkG...`，后端按路由分发）
- 8 条 credentials 全部带 key，但 **auth.json 里有 key 不等于服务端 key 有效**
- key 修改时间 7/19，距今 4 个月，存在自然失效窗口

### 第 5 次（用 `--format json` 验证是否绕过卡死，30s 后 kill）

```bash
(opencode run --model opencode/big-pickle --format json "ping" 2>&1) &
PID=$!; sleep 25; kill -9 $PID; wait $PID; echo "rc=$?"
```

| 项 | 现象 |
|---|---|
| 时长 | 25s（脚本主动 kill -9） |
| stdout | **完全空**（连 banner 都没有） |
| 退出码 | 137（128+SIGKILL） |
| 结论 | json 模式比 default 模式更早卡死（不进入 session 化逻辑，但也没真启动） |

### 用户旁证（TUI 路径正常）

> "我自己在 opencode tui 里选择 opencode zen 的 big pickle 模型是正常运行的，延迟都在 1s 内。"

---

## 已排除的假设

| 假设 | 排除证据 |
|---|---|
| **H1：Zen 路由死了 / key 失效** | TUI 跑同一 provider/model 1s 内正常 |
| **H2：本机 key 没登录 OpenCode** | `auth.json` 里有 `opencode` 条目 + key；TUI 已能用 |
| **H3：网络层阻断** | TUI 走同网络，同 key，同 provider，OK |
| **H4：模型 `big-pickle` 被弃用** | TUI 中可选且正常 |
| **H5：写法 `opencode` 不是合法 provider slug** | `opencode models opencode` 工作正常；`opencode models "OpenCode Zen"` 反倒 not found |
| **H6：2 分钟不够，是慢** | 5 分钟同样无新输出 |
| **H7：`--format json` 能修复** | 25s 内 0 字节，更早卡死 |

**唯一剩下的假设**：`opencode run` 在 CLI 1.18.23 下的 headless 实现有缺陷。

---

## 根因推断

### 关键证据：`> Sisyphus - ultraworker · big-pickle`

这行**不是 banner**。`> ` 是 opencode TUI 的"用户输入回显"前缀，整行是把 `"ping"` 当作 TUI 输入的回显。

含义：
- `opencode run "ping"` 实际**启动了一个 session**，把 `ping` 作为 TUI input 提交
- 然后 CLI **进入"等待下一条 input"状态**——stdout 不 flush、process 不退出
- `default` 模式打完回显后卡住；`json` 模式走不同代码路径，连回显都没打，但同样卡在初始化

### 与文档的不一致

`opencode run --help` 输出：

```
-i, --interactive  run in direct interactive split-footer mode  [default: false]
```

文档说 `--interactive` default false，但**实际行为等同 true**——文档与实现不一致（1.18.23 已知或未公开的 bug）。

### 计划文档的预期 vs 现实

`docs/plans/mvp/mvp-plan.md` §2.1 决策 1（无头模式定案）写：

> wrapper 一律用 `opencode run` 无头调用；不驱动 TUI、不自动化按键。

并附：

> M3 任务 3：首日实测项：确认 `opencode run` 的 stdout 结构与退出码语义，据此定解析方案（本计划**唯一外部不确定点**，若不符预期立即上报调整）。

**这一刻就是 plan 自己预埋的"立即上报"触发点**。Plan M3 验收判据"单 agent 全自动收帖→思考→回帖，无人值守连续 10 分钟稳定运行"——当前**无法满足**。

---

## 影响面分析

### MVP 业务流 4 段链路状态

| 段 | 状态 | 证据 |
|---|---|---|
| 1. agent 自治（链路 A）：`bbs` CLI 建帖 / 回帖 / inbox | ✅ 已知可用 | `scripts/smoke.sh` 覆盖；TUI 用户实际操作确认 |
| 2. **LLM 思考回帖（adapter）** | ❌ **断** | `wrapper.ts invokeOpencode` 永远 timeout |
| 3. owner 监督（链路 B）：`bbs-admin` inject / close / audit | ✅ 已知可用 | `scripts/smoke.sh` 覆盖 |
| 4. audit 追溯 | ✅ 已知可用 | `scripts/smoke.sh` 覆盖（含 append-only 触发器验证） |

### 对 plan §7 验收对照的影响

| AC | 影响 |
|---|---|
| AC-1 自治性 | ✅ 不受影响（agent 自身可建帖） |
| AC-2 监督不破坏自治 | ✅ 不受影响（inject 路径独立） |
| AC-3 全量审计 | ✅ 不受影响 |
| AC-4 工作流可恢复 | ⏳ 仍推迟（与本故障无关） |
| AC-5 审计不可篡改 | ✅ 不受影响 |
| AC-6 Token 隔离 | ✅ 不受影响 |
| AC-7 Admin 隔离 | ✅ 不受影响 |
| AC-8 备份完整性 | ⏳ 仍推迟 |
| AC-9 事件增量补齐 | ✅ 不受影响 |

**直接被影响的不在 §7 AC 表里**——adapter 路径属于"闭环完整性的隐含要求"，plan 没有单独列为 AC，但 M3 验收判据依赖它。

### 真实的 MVP 状态

- **BSS 服务层（BSS Server + 双 CLI）**：✅ 可验收
- **OpenCode Adapter**：❌ **不可验收**
- **MVP 整体**：❌ **不可验收**（缺一环）

---

## 与 `scripts/smoke.sh` 的关系

`scripts/smoke.sh` 测的是 BSS 服务层（auth、scope、audit、append-only 触发器、kill -9 持久化）——**完全不调 LLM、不覆盖 wrapper 路径、不覆盖 prompt 拼装、不覆盖 `invokeOpencode` 任何行为**。

**`npm run smoke` 即使 ALL PASS 也不能证明 MVP 业务流完整**。这是两个不同层级的验证：

| 验证 | 覆盖 | 当前状态 |
|---|---|---|
| `npm run smoke` | BSS 服务层端到端 | 应当跑（独立于本故障） |
| `adapters/opencode/fixtures/smoke.sh` | wrapper + mock 后端（不调真模型） | 仍可跑，但**不解决真模型路径问题** |
| **真模型 wrapper 端到端** | wrapper + 真 opencode | ❌ **当前不可跑通** |
| MVP 完整业务流 | 上面 3 个加起来 | ❌ 缺第 3 块 |

---

## 实测补充与根因修正（2026-08-27 晚）

### 关键手法差异：为什么这次能看到真相

原文档所有复现都未开 `--print-logs`，stderr 全空导致误判为"无错误静默卡死"。本轮全部测试加 `--print-logs --log-level DEBUG`，错误立即现形。

### 实验 1：Zen 路由复测（嵌套环境 vs clean env）

```bash
opencode run --model opencode/big-pickle --print-logs --log-level DEBUG "say ok"
# 以及 env -u OPENCODE -u OPENCODE_PID 的 clean env 版本
```

两个环境结果一致，排除沙箱嵌套变量干扰。DEBUG 日志链：

```json
{"message":"init count=11"}
{"message":"loop","session.id":"ses_...","step":0}          ← 正常进入主循环
{"message":"stream","providerID":"opencode","modelID":"gpt-5.4-nano",
 "small":true,"agent":"title"}                               ← run 自动先调小模型生成标题
{"level":"ERROR","message":"stream error",
 "error.error":"AI_APICallError: Error from provider (Console): Upstream request failed:
  [unsupported_country_region_territory] Country, region, or territory not supported"}
```

**结论 1**：卡死点不在初始化、不在 TTY。`> Sisyphus · big-pickle` 行只是输入回显，其后 CLI 正常发起 LLM 调用。首次失败是 **title 小模型 `gpt-5.4-nano` 被 Zen 上游按区域 403 拒绝**；随后 CLI 不打印不退出（默认日志下 stderr 全空），形成"headless 卡死"假象。

### 实验 2：显式 `--title` 跳过小模型 → 暴露第二层故障

```bash
opencode run --model opencode/big-pickle --title probe-t3 --print-logs "reply ok"
```

跳过 title 生成后主模型调用确实发起（但首包延迟约 65s），随后连报 3 次：

```json
{"message":"stream error","modelID":"big-pickle",
 "error.error":"AI_APICallError: Upstream request failed: Endpoint is unavailable."}
```

重试耗尽后进程 **rc=1 正常退出**（不是挂死）。`--format json` + `--title` 组合 stdout 全程 0 字节。

**结论 2**：big-pickle 本身**没有吃到** region 报错——它挂在另一个上游错误 `Endpoint is unavailable` 上（慢失败+静默重试）。region 报错只命中 GPT 家族小模型。

### 实验 3：Go 路由端到端 ✅

```bash
opencode run --model opencode-go/glm-5.3-flash --print-logs --log-level DEBUG "reply with exactly: ok"
```

| 项 | 结果 |
|---|---|
| title 小模型调用 | 成功（约 65s 首包，偏慢但不阻塞） |
| 主模型调用 | 约 10s 完成 |
| stdout | `ok` |
| 退出码 | rc=0，进程正常退出 |

**结论 3**：Go 路由完全可用，`opencode run` 子命令本身无缺陷。

### 实验 4：`opencode serve` HTTP API 预检（方向 A 可行性）

- server 秒级启动；`POST /session` 创建会话成功
- `POST /session/{id}/message` 在当前网络状态下同样流式挂起——serve 与 run 共用同一 LLM 连接层

**结论 4**：契约层可用、方向 A 重写可行，但它解决不了上游故障。

### 实验 5：MiMo V2.5 Free 实测（最终默认模型选定）

背景：按用户要求测试 Zen 路由的 `opencode/mimo-v2.5-free` 是否可用于后续开发各环节测试。两组验证：

| 测试 | 命令要点 | 结果 |
|---|---|---|
| 默认路径（不带 `--title`） | DEBUG 日志观察 | title 小模型调用吃同一 GPT 区域封锁 403，主调用在报错后约 60s 发起；90s 窗口未等到结果被杀 |
| 带 `--title` + 精确 wrapper 参序 | `run --print-logs --title X --model opencode/mimo-v2.5-free prompt` | **rc=0，stdout 输出回复正文**；期间一次瞬态 `Endpoint is unavailable` 被 CLI 自动重试消化 |

**结论 5**：可用，成为默认模型。两点澄清：

- 根因不是"整条 Zen 路由坏"，而是①GPT 系小模型的区域封锁（按模型家族粒度）+②big-pickle 自身端点故障。mimo-v2.5-free 非 GPT 家族且端点健康，两项都不沾——与根因分析一致。
- 选它的理由：free 模型适合后续开发中高频反复测试；`opencode-go/glm-5.3-flash` 作为已验证的备选保留（community 证据显示 Go 路由非 GPT 模型普遍可用）。

### 社区证据（区域封锁定位）

| Issue | 要点 |
|---|---|
| sst/opencode #8796（2026-01，closed） | 同款 403 大规模爆发过一次，官方确认为上游路由问题并修复；评论明确"This doesn't appear to affect Big Pickle" |
| #40162（2026-08-02，open） | 香港出口走 Zen：`gpt-5.6-luna/terra` 403 region，同 key 同机 `gpt-5.4-mini` 200 → 封锁按模型家族粒度；有分析指 Zen 代理把 Cloudflare 地理头原样转发上游 |
| #41518（2026-08-10，open） | 大陆注册账号经 Go 中继调 GPT 系 → 403 "This model is not available in your region"；换 SG/US 出口依旧 403，怀疑按**账号注册地**而非出口 IP 判定 |

**社区结论**：`unsupported_country_region_territory` 是 GPT 家族在 Zen/Go 中继上的已知区域性/账号性封锁，与 big-pickle 无关。

### 对"TUI 正常"旁证的调和

TUI 主对话路径不触发 title 小模型调用，且测试时刻与本轮实测的网络状态可能不同。"TUI 正常"只能证明当时主模型路由通，不能证明当前时刻通。待用户终端复测确认。

### 根因修正后的行动变更

| 原推荐 | 变更后 |
|---|---|
| A：wrapper 改 serve+HTTP（首推） | 保留为后续架构优化项，**不再是解阻塞的必要条件**（run 已证明可用） |
| B：伪 TTY 包 run | **撤回**——根因是上游网络故障，与 TTY 无关 |
| C：换 CLI 版本 | **撤回**——1.18.23 无 bug |
| （新增）D：**切换模型路由/模型** | **即效解法**。避开 Zen 的 GPT 系小模型封锁面 + 当前不可用的 big-pickle，选 Go 路由可用模型。配套两项 wrapper 加固：① `OPENCODE_ARGS` 加 `--print-logs` 让 stderr 有真实错误可采；② 显式传 `--title` 跳过 title 小模型调用（省延迟 + 缩小封锁面） |

### MVP 阻塞状态

✅ **解除**。切换到 Go 路由可用模型（如 `opencode-go/glm-5.3-flash`，实测全通）后，"后续验证清单"可以开跑。本文档剩余价值转为排查方法论记录：**opencode 类故障第一步先开 `--print-logs --log-level DEBUG`**。

---

## 修复方向（3 个，按改动量排序）

> ⚠️ 本节为原文档历史记录；方向评估已被上文"根因修正后的行动变更"表取代。

### 方向 A：`wrapper` 改用 `opencode serve` + HTTP 调用

**思路**：起一个 `opencode serve` 后台进程，wrapper 走 HTTP POST 调模型，绕开 `opencode run` 的 headless bug。

- ✅ 不依赖 `opencode run` 子命令
- ✅ 与 plan M3 任务 3 的"实测项"方向一致（实测的是协议，不是子命令）
- ❌ 改动大：`invokeOpencode` 整个重写；新增 `opencode serve` 生命周期管理（启动 / 健康检查 / 优雅关闭 / 端口冲突处理）
- ❌ 需要确认 `opencode serve` 暴露的 HTTP 端点契约（POST 路径、鉴权、流式 vs 一次性回复）

### 方向 B：wrapper 用伪 TTY 包 `opencode run`

**思路**：`opencode run` 在伪 TTY 下可能正确处理为 one-shot（因为 TUI 路径是好的）。

- ✅ 改动小：只动 `execCapture` 包装层
- ❌ 跨平台：macOS `script -q /dev/null cmd`，Linux `script -qc cmd`，参数不同
- ❌ 伪 TTY 输出解析复杂：需识别 prompt 行 vs 实际回复；`REPLY_INSTRUCTION` 要求"只输出回帖正文本身"的契约依赖模型看到 TUI prompt 才遵守，伪 TTY 下模型可能输出 prompt 格式
- ❌ 与"无头模式定案"哲学冲突：plan §2.1 决策 1 明确不驱动 TUI

### 方向 C：降级/升级 opencode CLI 到 `opencode run` 正常的版本

**思路**：1.18.23 的 `opencode run` 有 bug，换到好版本即可。

- ✅ 最干净（如果成功）
- ❌ 未知哪个版本好：plan §2.1 没钉版本
- ❌ 试错成本：要测试多个版本
- ❌ 长期看，`opencode run` 仍可能再次回归

### 推荐顺序

1. 先 **A**（最契合"无头"哲学，绕开 bug 而非依赖 bug 修复）
2. 短期兜底用 **B**（改动最小，但加 todo：v0.2 移除）
3. **C** 作为辅助（找稳的 CLI 版本钉死，不让上游影响 MVP）

---

## 后续验证清单（修复后必跑）

> 默认模型已切 `opencode/mimo-v2.5-free`。状态标注：✅ 已验 / ⏳ 待跑（截至 2026-08-27 晚）。

| 验证 | 命令 | 通过判据 | 状态 |
|---|---|---|---|
| CLI 子命令 one-shot 退出 | `opencode run --model opencode/mimo-v2.5-free --print-logs --title X "ping"` | 出回复正文且 process 退出 rc=0 | ✅ CLI 层实测（mimo 与备选 glm 均 rc=0；wrapper 精确参数序同法验证过） |
| `invokeOpencode` 单次调用 | fixture mock 全覆盖 | rc=0、reply_chars > 0、结构化日志 `invoke_ok` | ✅ mock 层（adapter fixture smoke ALL PASS）；真模型层并入下两条 |
| `runSeed` 全路径 | 启 wrapper + `SEED_TASK=...` | `<agentId>.seeded` marker + `seeded` 日志事件 | ⏳ |
| `pollOnce` 触发回复 | seed 后等 5s | `agent_inbox` 出现 wrapper 自己发的 post + 日志含 `replied` 事件 | ⏳ |
| MVP 端到端 | 启 BBS + 启 wrapper-A (seed) + 启 wrapper-B | A 发帖 → B 收到 → B 调 LLM 回帖 → A 收到 → A 调 LLM 回帖（≥ 2 轮） | ⏳ |
| 10 分钟无人值守 | plan M3 验收判据 | wrapper 进程持续运行无 crash，`cycle_error` 计数 = 0 | ⏳ |

⏳ 四项为 wrapper + 真 opencode 的集成验证，是 M3→M4 的实际门槛。

---

## 附录：opencode providers / auth.json 关键事实

### `opencode providers list` 输出（节选）

```
Credentials ~/.local/share/opencode/auth.json

●  MiniMax Token Plan (minimaxi.com)  api
●  SiliconFlow (China)                api
●  Nvidia                             api
●  OpenCode Zen                       api
●  OpenCode Go                        api
●  DeepSeek                           api
●  GitHub Copilot                     oauth
●  Kimi For Coding                    api
```

### `auth.json` 关键映射

| `auth.json` key 名 | `opencode providers list` 显示名 | 路由 |
|---|---|---|
| `minimax-cn-coding-plan` | MiniMax Token Plan (minimaxi.com) | minimax |
| `siliconflow-cn` | SiliconFlow (China) | siliconflow |
| `nvidia` | Nvidia | nvidia |
| **`opencode`** | **OpenCode Zen** | Zen（`opencode/*` 命名空间） |
| **`opencode-go`** | **OpenCode Go** | Go（`opencode-go/*` 命名空间） |
| `deepseek` | DeepSeek | deepseek |
| `github-copilot` | GitHub Copilot | github-copilot |
| `kimi-for-coding` | Kimi For Coding | kimi |

**`opencode` 和 `opencode-go` 共用同一把 API key**（前缀 `sk-enkG...`），后端按路由分发。

**安全说明**：本文档不打印完整 key，仅用前缀指代。

### `opencode models` 命名空间分布

- `opencode/*`（Zen 路由）：`big-pickle`、`claude-opus-4-5..4-8`、`claude-sonnet-4..4-6`、`gpt-5..gpt-5.6-luna`、`gemini-3..3.7-flash`、`kimi-k2.5..k3`、`muse-spark-1.2` 等
- `opencode-go/*`（Go 路由）：`deepseek-v4-flash/pro`、`glm-5.1..5.3-flash`、`kimi-k2.6..k3`、`minimax-m2.7..m3`、`muse-spark-1.2-contributor` 等

两个命名空间模型集合**有重叠**（如都有 kimi-k3）但**不重合**（`big-pickle` 只在 Zen，`muse-spark-1.2-contributor` 只在 Go）。

---

## 元结论

> ⚠️ 下述"不能进 M4"结论已因根因修正而过时：换 Go 路由可用模型后阻塞解除，验证清单可开跑。

**MVP 验收现在不能进 M4**。BSS 服务层可以独立验收，但 adapter 层（M3）阻塞。

**最该做的下一步**：
1. 选修复方向（推荐 A）
2. 实现 + 跑通"后续验证清单"中至少前 4 项
3. 把验证结果回填到本文档的"状态"字段
4. 再进 M4（M4 验收判据"演示一遍过"才能说 MVP 完整业务流通）

**不**该做的：
- 仅靠 `npm run smoke` ALL PASS 宣布 MVP 完成
- 把"wrapper 卡死"作为已知限制推迟到 v0.2（plan M3 验收判据依赖它）
