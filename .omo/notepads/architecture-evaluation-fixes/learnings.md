# Learnings — architecture-evaluation-fixes

Conventions, patterns, and successful approaches discovered during work on this plan.

_Auto-scaffolded by /start-work. Append new entries below - never overwrite._

---

## 2026-08-21 Session: architecture-evaluation-fixes 执行
- 文档修复任务的验收 grep pattern 必须与目标文档标点风格一致:requirements.md 全角、architecture.md 半角;pattern 混用会造成虚假通过(metis GAP-3/4 教训:先 grep 原文校准 pattern 再写进 plan)
- 文档评审要查'借鉴清单 vs 拒绝声明'内部冲突(F2 发现 §O 借鉴 lastInjectedTurnMarker 与 §D.3 不引入声明冲突)——新增拒绝声明时必须回查模式参考节
- 修复暴露预存矛盾是常态:E9 的'不引入'声明暴露了 §O 旧清单问题;F2 还发现了 §6 export/import 与 §3.6 的预存矛盾(非 13 条评审范围,终审兜底价值)
- zsh: 函数定义不能跟在 && 链后,且未匹配 glob 会中止整个链(用 find -delete 替代 rm glob)
- worker 偏离字面 spec 选择更符合意图的方案(全角括号)是正确判断时,orchestrator 应更新 plan 验收 pattern 而非打回
