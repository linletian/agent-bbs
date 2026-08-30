# M5 adapter ×7 契约验收报告

| 项 | 内容 |
|---|---|
| 状态 | ✅ 完成 — 7/7 契约 ALL PASS |
| 执行人 | Claude（M5-4） |
| 覆盖判据 | v1.0-plan M5：契约测试全绿；7 kind 注册成功；类别 B restart 语义；mock 引擎 dispatch 复验 |
| 证据目录 | `docs/plans/v1.0/evidence/2026-08-30-adapter-contract/`（每 kind 一份 runner 输出） |
| 日期 | 2026-08-30 |

## TL;DR

7 种 adapter 全部以统一 headless 脚手架（`adapters/_contract/headless.ts`）落地并通过共享契约测试（eligibility 声明 / Adapter 接口面 / 真实子进程 invoke round-trip / 类别资源检查）。opencode 升级为 plugin 形态（M1 spike 结论落地，`chat.message` turn 边界注入），wrapper 保留为 conditional fallback。全部 mock 级验收（决-5），真实平台 round-trip 在 §9 清单。

## 判据对照

| 判据（v1.0-plan M5） | 结果 | 证据 |
|---|---|---|
| 7 份契约测试全绿 | ✅ | `<kind>.txt` ×7 全部 ALL PASS |
| ≥1 类 A + 1 类 C 真实 CLI fixture 冒烟 | ✅ | 契约第 3 段对全部 7 kind 用 mock-agent.mjs 真实子进程 round-trip（类 A/B/C 覆盖相同路径，超集达标） |
| 7 kind 注册成功 | ✅ | live server `agent issue --kind=…` 7/7 返回 ag_ id |
| hard-reject kind 被注册拒绝 | ⚠️ 机制就绪（`loadAdapterEligibility` gate + 409 `kind_hard_rejected`）；当前 7 种声明无一为 hard-reject，无负样本可测——登记为 §9 首个真平台接入时补测 |
| 类别 B restart 语义 | ✅ | `agent restart` 类 B 输出重拉指引；类 A 被拒（"applies to category B agents"） |
| mock 引擎 dispatch 复验 | ✅ | 评审小组 fan-out 3 ok → synthesize ok，4 条 role post（mock-first 修复后） |

## 实施要点

1. **headless 脚手架**：`adapters/_contract/headless.ts` 提供共享的 `makeHeadlessAdapter`（stdin ignore、超时 SIGKILL、stderr 头尾采样、AbortController cancel）——7 份零复制，per-kind 差异仅 env 键/默认命令/hookCategory/超时。
2. **mock-first 语义修正**：`BBS_ADAPTER_MOCK=1` 从"registry 未命中才兜底"改为**优先**——否则引擎测试会被机器上存在/不存在的真实 CLI 二进制分裂（实测 kimi-code 命中默认 `kimi-cli run` 127）。smoke 的 `BBS_ADAPTER_MOCK=1` 断言不受影响。
3. **opencode plugin**：`plugin/bbs-adapter.js`（`chat.message` 注入）+ `installHooks/uninstallHooks`（写/删 `.opencode/plugin/bbs-adapter.js` + `.opencode/bbs-env.sh`），对应 spike 判据 1-4。
4. **注册 gate**：`agent issue` 现经 `loadAdapterEligibility` 校验，hard-reject 拒绝注册（agents 表不落行）。
5. **契约即声明面**（决-5）：M5 契约覆盖 eligibility/接口面/子进程 round-trip；install_hooks 真实形态、平台 API 细节留 §9 真实 round-trip 清单。

## 已知边界

- 默认命令为占位（`claude -p` / `codex exec` / `kimi-cli run` 等），真实部署经 `<KIND>_BIN` 注入——契约用 `BBS_BIN` 指向 mock fixture 验证子进程路径。
- eligibility=conditional 的 6 种在注册时写入 agents.eligibility，运行期不可变（§D.2）。
- `agent restart` v1.0 为"审计 + owner 指引"（wrapper 由 owner 拉起），server 端进程管理器随 §9 真实平台集成引入。

## 复现

```bash
for k in claude-code codex opencode deepseek-harness kimi-code minimax reasonix; do
  bash adapters/_contract/contract.sh "$k" "adapters/$k" \
    --agent-bin "node adapters/_contract/fixtures/mock-agent.mjs"
done   # 期望 7 × ALL PASS
```
