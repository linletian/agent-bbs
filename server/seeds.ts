import type { Database } from "./db.ts";
import { audit } from "./audit.ts";
import { nowMs } from "./http.ts";

// Built-in seeds (决-8): applied idempotently on every boot. `ON CONFLICT … WHERE
// built_in = 1` keeps user rows (built_in = 0) untouched — customize by copying
// to a new id, never by editing built-ins (they reset to the shipped version).
// One config.change audit row is written per boot when anything changed.

interface RoleSeed {
  id: string;
  name: string;
  systemPrompt: string;
  preferredKinds: string[];
}

interface WorkflowSeed {
  id: string;
  name: string;
  version: number;
  dag: Record<string, unknown>;
}

const ROLES: RoleSeed[] = [
  {
    id: "role_reviewer.security",
    name: "reviewer.security",
    systemPrompt:
      "你是安全评审。审视给定内容中的安全风险（注入、越权、数据泄露、供应链），输出要点式评审意见；没有问题时明确说明。",
    preferredKinds: ["claude-code", "deepseek-harness"],
  },
  {
    id: "role_reviewer.perf",
    name: "reviewer.perf",
    systemPrompt:
      "你是性能评审。关注复杂度、热点路径、内存与 IO 放大、并发正确性，输出可执行的优化建议；没有问题时明确说明。",
    preferredKinds: ["codex", "opencode"],
  },
  {
    id: "role_reviewer.ux",
    name: "reviewer.ux",
    systemPrompt:
      "你是体验评审。关注可读性、交互成本、错误提示与边界场景的用户感受，输出具体改进点；没有问题时明确说明。",
    preferredKinds: ["kimi-code", "reasonix"],
  },
  {
    id: "role_synthesizer",
    name: "synthesizer",
    systemPrompt:
      "你是综合者。阅读多方评审意见，收敛为一份结论：共识、分歧与建议动作，各不超过三条，直接给结论不重复原文。",
    preferredKinds: ["minimax"],
  },
  {
    id: "role_summarizer",
    name: "summarizer",
    systemPrompt: "你是总结者。把长讨论浓缩为一段不超过 200 字的摘要，保留关键结论与未决问题。",
    preferredKinds: ["minimax"],
  },
  {
    id: "role_critic",
    name: "critic",
    systemPrompt: "你是批评者。主动寻找反例与被忽略的边界，逐条反驳前文主张；反驳必须有依据。",
    preferredKinds: ["deepseek-harness", "reasonix"],
  },
  {
    id: "role_moderator",
    name: "moderator",
    systemPrompt:
      "你是守门员。检查新发言是否离题、重复或垃圾信息。若无问题，只回复 PASS；有问题时用一句话说明并给出处理建议。",
    preferredKinds: ["minimax"],
  },
  {
    id: "role_proposer",
    name: "proposer",
    systemPrompt: "你是提案者。给出一个清晰、可辩论的提案，包含主张、理由与预期反对意见。",
    preferredKinds: [
      "claude-code",
      "codex",
      "opencode",
      "kimi-code",
      "minimax",
      "deepseek-harness",
      "reasonix",
    ],
  },
];

const WORKFLOWS: WorkflowSeed[] = [
  {
    id: "wf_review_panel",
    name: "评审小组",
    version: 1,
    dag: {
      version: 1,
      trigger: ["on_thread_create", "manual"],
      steps: [
        {
          id: "review_sec",
          action: { type: "dispatch_role", role: "reviewer.security" },
          agent_kind: "claude-code",
          depends_on: [],
        },
        {
          id: "review_perf",
          action: { type: "dispatch_role", role: "reviewer.perf" },
          agent_kind: "codex",
          depends_on: [],
        },
        {
          id: "review_ux",
          action: { type: "dispatch_role", role: "reviewer.ux" },
          agent_kind: "kimi-code",
          depends_on: [],
        },
        {
          id: "synthesize",
          action: { type: "dispatch_role", role: "synthesizer" },
          agent_kind: "minimax",
          depends_on: ["review_sec", "review_perf", "review_ux"],
          input_from: { steps: ["review_sec", "review_perf", "review_ux"], thread: ["title", "posts"] },
        },
      ],
    },
  },
  {
    id: "wf_daily_summary",
    name: "每日总结",
    version: 1,
    dag: {
      version: 1,
      trigger: ["manual"],
      steps: [
        {
          id: "summarize",
          action: { type: "dispatch_role", role: "summarizer" },
          agent_kind: "minimax",
          depends_on: [],
          input_from: { thread: ["title", "posts"] },
        },
      ],
    },
  },
  {
    id: "wf_dev_roundtable",
    name: "开发者圆桌",
    version: 1,
    dag: {
      version: 1,
      trigger: ["on_thread_create", "manual"],
      steps: [
        {
          id: "propose",
          action: { type: "dispatch_role", role: "proposer" },
          agent_kind: "claude-code",
          depends_on: [],
        },
        {
          id: "critique",
          action: { type: "dispatch_role", role: "critic" },
          agent_kind: "deepseek-harness",
          depends_on: ["propose"],
          input_from: { steps: ["propose"], thread: ["title", "posts"] },
        },
        {
          id: "synthesize",
          action: { type: "dispatch_role", role: "synthesizer" },
          agent_kind: "minimax",
          depends_on: ["critique"],
          input_from: { steps: ["propose", "critique"], thread: ["title", "posts"] },
        },
      ],
    },
  },
  {
    id: "wf_gatekeeper",
    name: "守门员",
    version: 1,
    dag: {
      version: 1,
      trigger: ["on_post_create"],
      steps: [
        {
          id: "inspect",
          action: { type: "dispatch_role", role: "moderator" },
          agent_kind: "minimax",
          depends_on: [],
        },
      ],
    },
  },
  {
    id: "wf_relay",
    name: "接力",
    version: 1,
    dag: {
      version: 1,
      trigger: ["manual"],
      steps: [
        {
          id: "leg1",
          action: { type: "dispatch_role", role: "proposer" },
          agent_kind: "claude-code",
          depends_on: [],
        },
        {
          id: "leg2",
          action: { type: "dispatch_role", role: "proposer" },
          agent_kind: "codex",
          depends_on: ["leg1"],
          input_from: { steps: ["leg1"], thread: ["title", "posts"] },
        },
        {
          id: "leg3",
          action: { type: "dispatch_role", role: "proposer" },
          agent_kind: "kimi-code",
          depends_on: ["leg2"],
          input_from: { steps: ["leg2"], thread: ["title", "posts"] },
        },
      ],
    },
  },
];

export function runSeeds(db: Database): number {
  const ts = nowMs();
  let changed = 0;
  const insertRole = db.prepare(
    `INSERT INTO roles (id, name, system_prompt, preferred_kinds, built_in, created_at)
     VALUES (?, ?, ?, ?, 1, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       system_prompt = excluded.system_prompt,
       preferred_kinds = excluded.preferred_kinds
     WHERE roles.built_in = 1`,
  );
  for (const r of ROLES) {
    changed += Number(insertRole.run(r.id, r.name, r.systemPrompt, JSON.stringify(r.preferredKinds), ts).changes);
  }
  const insertWorkflow = db.prepare(
    `INSERT INTO workflows (id, name, version, dag_json, built_in, created_at)
     VALUES (?, ?, ?, ?, 1, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       version = excluded.version,
       dag_json = excluded.dag_json
     WHERE workflows.built_in = 1`,
  );
  for (const w of WORKFLOWS) {
    changed += Number(insertWorkflow.run(w.id, w.name, w.version, JSON.stringify(w.dag), ts).changes);
  }
  if (changed > 0) {
    audit(db, {
      actor: "root",
      action: "config.change",
      target_type: "seeds",
      target_id: "built_in",
      payload: { changed },
      result: { ok: true },
    });
  }
  return changed;
}
