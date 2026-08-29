import type { Database } from "./db.ts";
import { nextSeq } from "./seq.ts";
import { audit } from "./audit.ts";
import { nowMs, tx } from "./http.ts";
import { ApiError } from "./http.ts";
import { getAgentById } from "./auth.ts";
import { resolveAdapter } from "../adapters/registry.ts";

// Workflow engine (architecture.md §I, v1.0-plan 决-9/10/11).
// Invariants: 先落库再执行 (§0.4) — every step row exists in `pending` before its
// action runs; idempotency via workflow_runs.idempotency_key UNIQUE (Q3); crash
// recovery re-runs only pending steps (AC-4); dispatch reads dag by run.workflow_id
// (决-11). Trigger scope: on_post_create fires only for agent/root posts —
// role_instance output never re-triggers (决-9 anti self-excitation).
// v1.0 dag action support: dispatch_role + write_post full; call_http behind the
// owner allowlist (v1.0: allowlist unconfigured -> rejected, Q5); branch/delay
// fail the run with unsupported_action (决-9).
// Concurrency: steps of one run fire by DAG readiness (same-batch parallel);
// runs capped at MAX_RUNNING_RUNS (§Q.1 scale).

const MAX_RUNNING_RUNS = 5;
const INVOKE_TIMEOUT_MS = 600_000; // §F.1 default; owner-tunable comes with real adapters

interface DagAction {
  type: string;
  role?: string;
  body?: string;
  url?: string;
  method?: string;
}

interface DagStep {
  id: string;
  action: DagAction;
  agent_kind: string;
  depends_on: string[];
  input_from?: {
    thread?: string[];
    steps?: string[];
  };
  output_schema?: unknown;
}

interface Dag {
  version: number;
  trigger: string[];
  steps: DagStep[];
}

interface RunRow {
  id: string;
  thread_id: string;
  workflow_id: string;
  state: "pending" | "running" | "succeeded" | "failed" | "cancelled";
  ctx_json: string;
  idempotency_key: string;
  seq: number;
}

function parseDag(dagJson: string): Dag {
  const dag = JSON.parse(dagJson) as Dag;
  if (!Array.isArray(dag.steps) || dag.steps.length === 0) {
    throw new ApiError(400, "bad_dag", "workflow dag_json must contain a non-empty steps array");
  }
  const ids = new Set(dag.steps.map((s) => s.id));
  for (const s of dag.steps) {
    if (ids.size !== dag.steps.length) {
      throw new ApiError(400, "bad_dag", "duplicate step ids in dag");
    }
    for (const dep of s.depends_on ?? []) {
      if (!ids.has(dep)) {
        throw new ApiError(400, "bad_dag", `step '${s.id}' depends on unknown step '${dep}'`);
      }
    }
    if (!s.agent_kind) {
      throw new ApiError(400, "bad_dag", `step '${s.id}' is missing agent_kind (Q1)`);
    }
  }
  return dag;
}

/** Steps whose deps are all satisfied and that have no row yet (or a pending row). */
function readySteps(dag: Dag, db: Database, runId: string): DagStep[] {
  const done = new Set(
    (
      db
        .prepare("SELECT step_id, state FROM step_runs WHERE run_id = ? AND state IN ('ok')")
        .all(runId) as unknown as Array<{ step_id: string; state: string }>
    ).map((r) => r.step_id),
  );
  const rows = db
    .prepare("SELECT step_id, state FROM step_runs WHERE run_id = ?")
    .all(runId) as unknown as Array<{ step_id: string; state: string }>;
  const rowState = new Map(rows.map((r) => [r.step_id, r.state]));
  return dag.steps.filter((s) => {
    if ((rowState.get(s.id) ?? "none") !== "none" && rowState.get(s.id) !== "pending") {
      return false; // already running/done/error/skipped/cancelled
    }
    return (s.depends_on ?? []).every((d) => done.has(d));
  });
}

function threadContext(db: Database, threadId: string, runId: string, inputFrom: DagStep["input_from"]): unknown {
  if (!inputFrom) {
    const th = db
      .prepare("SELECT title FROM threads WHERE id = ?")
      .get(threadId) as { title: string } | undefined;
    const posts = db
      .prepare(
        "SELECT author_kind, author_agent_id, author_role_id, body FROM posts WHERE thread_id = ? ORDER BY seq ASC",
      )
      .all(threadId);
    return { thread: { title: th?.title ?? threadId }, posts };
  }
  const out: Record<string, unknown> = {};
  if (inputFrom.thread?.includes("title")) {
    const th = db
      .prepare("SELECT title FROM threads WHERE id = ?")
      .get(threadId) as { title: string } | undefined;
    out["title"] = th?.title ?? threadId;
  }
  if (inputFrom.thread?.includes("posts")) {
    out["posts"] = db
      .prepare(
        "SELECT author_kind, author_agent_id, author_role_id, body FROM posts WHERE thread_id = ? ORDER BY seq ASC",
      )
      .all(threadId);
  }
  if (inputFrom.steps) {
    const steps: Record<string, unknown> = {};
    for (const sid of inputFrom.steps) {
      const row = db
        .prepare("SELECT step_id, state, output_json FROM step_runs WHERE run_id = ? AND step_id = ?")
        .get(runId, sid) as
        | { step_id: string; state: string; output_json: string | null }
        | undefined;
      steps[sid] = row
        ? { state: row.state, output: row.output_json ? JSON.parse(row.output_json) : null }
        : null;
    }
    out["steps"] = steps;
  }
  return out;
}

function composePrompt(role: { name: string; system_prompt: string }, input: unknown): string {
  // callers always pass a resolved role (runStep throws beforehand) — no fallback branch
  return `${role.system_prompt}\n\n【角色】${role.name}\n\n【上下文】\n${JSON.stringify(input, null, 2)}`;
}

/** Deterministic agent pick: smallest eligible+enabled id among agents of the step's kind (决-10). */
function pickAgentForStep(db: Database, kind: string, runId: string, stepId: string): string {
  const rows = db
    .prepare(
      "SELECT id FROM agents WHERE kind = ? AND enabled = 1 AND eligibility != 'hard-reject' ORDER BY id ASC",
    )
    .all(kind) as unknown as Array<{ id: string }>;
  if (rows.length === 0) {
    throw new ApiError(
      409,
      "no_agent_for_kind",
      `step '${stepId}' of run '${runId}': no enabled agent with kind '${kind}'`,
    );
  }
  return rows[0]!.id;
}

function runPost(
  db: Database,
  runId: string,
  threadId: string,
  roleId: string | null,
  text: string,
  stepKey: string,
): string {
  // engine-side guard mirroring the route layer (requirements §3.2): a closed
  // thread refuses ALL new writes, including workflow-produced posts — the step
  // fails with thread_closed and cascade marks dependents skipped.
  const thread = db.prepare("SELECT state FROM threads WHERE id = ?").get(threadId) as
    | { state: string }
    | undefined;
  if (!thread) throw new ApiError(404, "thread_not_found", `thread '${threadId}' vanished`);
  if (thread.state === "closed") {
    throw new ApiError(409, "thread_closed", `thread '${threadId}' is closed (terminal)`);
  }
  const pId = `p_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const ts = nowMs();
  const s = nextSeq(db);
  db.prepare(
    `INSERT INTO posts (id, thread_id, author_kind, author_agent_id, author_role_id, body, seq, created_at)
     VALUES (?, ?, 'role_instance', NULL, ?, ?, ?, ?)`,
  ).run(pId, threadId, roleId, text, s, ts);
  // role instance output reaches subscribers but never re-triggers on_post_create (决-9):
  // inbox-only fan-out, deliberately NOT routed through the trigger path.
  db.prepare(
    `INSERT INTO agent_inbox (agent_id, post_id, post_seq, delivered_at)
     SELECT s.agent_id, ?, ?, ? FROM thread_subscriptions s
     WHERE s.thread_id = ?`,
  ).run(pId, s, ts, threadId);
  audit(db, {
    // role posts attribute to the role (§J.1); write_post has no role and
    // attributes to the workflow step for run-level traceability
    actor: roleId ? `role:${roleId}` : `workflow:${runId}:step:${stepKey}`,
    action: "post.create",
    target_type: "post",
    target_id: pId,
    payload: { thread_id: threadId, run_id: runId, step: stepKey },
    result: { ok: true },
  });
  return pId;
}

// ---------------------------------------------------------------------------
// run lifecycle
// ---------------------------------------------------------------------------

const draining = new Set<string>();

/** In-flight invoke registry: runId -> agentId+kind, for cancelRun aborts (F1). */
const inFlightInvokes = new Map<string, Set<{ agentId: string; kind: string }>>();

function inFlightFor(runId: string): Array<{ agentId: string; kind: string }> {
  return [...(inFlightInvokes.get(runId) ?? [])];
}

function registerInFlight(runId: string, agentId: string, kind: string): void {
  const set = inFlightInvokes.get(runId) ?? new Set();
  set.add({ agentId, kind });
  inFlightInvokes.set(runId, set);
}

function unregisterInFlight(runId: string, agentId: string, kind: string): void {
  const set = inFlightInvokes.get(runId);
  if (!set) return;
  for (const entry of set) {
    if (entry.agentId === agentId && entry.kind === kind) set.delete(entry);
  }
  if (set.size === 0) inFlightInvokes.delete(runId);
}

/**
 * Fire-and-forget driver: schedules each not-yet-draining run. Steps execute by
 * DAG readiness with same-batch parallel invokes; the run settles when no step
 * is ready and none is in flight.
 */
export function resumeEngine(db: Database): void {
  const runnable = db
    .prepare("SELECT id FROM workflow_runs WHERE state IN ('pending', 'running')")
    .all() as unknown as Array<{ id: string }>;
  for (const r of runnable) {
    if (draining.has(r.id)) continue;
    const running = draining.size;
    if (running >= MAX_RUNNING_RUNS) return; // cap reached; retried on next settle
    scheduleRun(db, r.id);
  }
}

function scheduleRun(db: Database, runId: string): void {
  if (draining.has(runId)) return;
  if (draining.size >= MAX_RUNNING_RUNS) return; // retried when a slot frees
  draining.add(runId);
  queueMicrotask(() => {
    void drainRun(db, runId)
      .then((progress) => {
        draining.delete(runId);
        if (progress) {
          resumeEngine(db); // advanced — wake queued runs and this run's next wave
        } else {
          const st = db.prepare("SELECT state FROM workflow_runs WHERE id = ?").get(runId) as
            | { state: string }
            | undefined;
          if (st && (st.state === "running" || st.state === "pending")) {
            // Unreachable after cascade skip — fail with a state breakdown for
            // diagnosability (F7: a bare "run_stuck" hides the real cause).
            const dist = db
              .prepare("SELECT state, COUNT(*) AS n FROM step_runs WHERE run_id = ? GROUP BY state")
              .all(runId) as unknown as Array<{ state: string; n: number }>;
            failRun(
              db,
              runId,
              "run_stuck",
              `no ready steps and no in-flight work; step states: ${dist.map((d) => `${d.state}=${d.n}`).join(", ") || "none"}`,
            );
          }
        }
      })
      .catch(() => {
        draining.delete(runId);
      });
  });
}

async function drainRun(db: Database, runId: string): Promise<boolean> {
  const run = db.prepare("SELECT * FROM workflow_runs WHERE id = ?").get(runId) as
    | RunRow
    | undefined;
  if (!run || (run.state !== "pending" && run.state !== "running")) return false;
  if (run.state === "pending") {
    tx(db, () => {
      db.prepare("UPDATE workflow_runs SET state = 'running' WHERE id = ? AND state = 'pending'").run(runId);
    });
  }
  let dag: Dag;
  try {
    const wf = db
      .prepare("SELECT dag_json FROM workflows WHERE id = ?")
      .get(run.workflow_id) as { dag_json: string } | undefined;
    if (!wf) throw new Error(`workflow '${run.workflow_id}' vanished`);
    dag = parseDag(wf.dag_json);
  } catch (e) {
    failRun(db, runId, e instanceof ApiError ? e.code : "bad_dag", String(e));
    return false;
  }

  while (true) {
    if (isCancelled(db, runId)) return false;
    const ready = readySteps(dag, db, runId);
    if (ready.length === 0) break;
    // persist step rows first (§0.4), then fire same-batch invokes in parallel
    const prepared: Array<{ step: DagStep; key: string }> = [];
    for (const step of ready) {
      const key = `${runId}:${step.id}`;
      const existing = db
        .prepare("SELECT id FROM step_runs WHERE run_id = ? AND step_id = ?")
        .get(runId, step.id);
      if (!existing) {
        tx(db, () => {
          const srId = `sr_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
          const s = nextSeq(db);
          db.prepare(
            `INSERT INTO step_runs (id, run_id, step_id, state, input_json, idempotency_key, seq, created_at)
             VALUES (?, ?, ?, 'pending', ?, ?, ?, ?)`,
          ).run(srId, runId, step.id, JSON.stringify(step.action), key, s, nowMs());
        });
      }
      prepared.push({ step, key });
    }
    if (isCancelled(db, runId)) return false;
    await Promise.all(prepared.map(({ step, key }) => runStep(db, run, dag, step, key)));
  }
  cascadeSkipped(db, runId, dag);
  settleRun(db, runId, dag);
  return true;
}

function isCancelled(db: Database, runId: string): boolean {
  const r = db.prepare("SELECT state FROM workflow_runs WHERE id = ?").get(runId) as
    | { state: string }
    | undefined;
  return r?.state === "cancelled";
}

const BLOCKING_STATES = ["error", "skipped", "cancelled"];

/**
 * Transitive failure cascade: any step whose dependency landed in a blocking
 * state is marked skipped(error=upstream_failed) so the run can always reach a
 * terminal state. Without this, a failed fan-out leg would leave the join step
 * permanently unschedulable (run stuck in `running`).
 */
function cascadeSkipped(db: Database, runId: string, dag: Dag): void {
  const rows = db
    .prepare("SELECT step_id, state FROM step_runs WHERE run_id = ?")
    .all(runId) as unknown as Array<{ step_id: string; state: string }>;
  const stateById = new Map(rows.map((r) => [r.step_id, r.state]));
  for (let pass = 0; pass < dag.steps.length; pass++) {
    let dirty = false;
    for (const s of dag.steps) {
      const st = stateById.get(s.id) ?? "none";
      if (st !== "none" && st !== "pending") continue;
      const blocked = (s.depends_on ?? []).some((d) => BLOCKING_STATES.includes(stateById.get(d) ?? "none"));
      if (!blocked) continue;
      const srId = `sr_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
      const seq = nextSeq(db);
      db.prepare(
        `INSERT INTO step_runs (id, run_id, step_id, state, input_json, error, idempotency_key, seq, created_at)
         VALUES (?, ?, ?, 'skipped', ?, 'upstream_failed', ?, ?, ?)
         ON CONFLICT(idempotency_key) DO UPDATE SET
           state = 'skipped', error = 'upstream_failed'
           WHERE step_runs.state IN ('pending', 'running')`,
      ).run(srId, runId, s.id, JSON.stringify(s.action), `${runId}:${s.id}`, seq, nowMs());
      stateById.set(s.id, "skipped");
      dirty = true;
    }
    if (!dirty) break;
  }
}

async function runStep(
  db: Database,
  run: RunRow,
  dag: Dag,
  step: DagStep,
  idempotencyKey: string,
): Promise<void> {
  tx(db, () => {
    db.prepare(
      "UPDATE step_runs SET state = 'running' WHERE run_id = ? AND step_id = ? AND state = 'pending'",
    ).run(run.id, step.id);
  });
  const markError = (code: string, message: string): void => {
    tx(db, () => {
      db.prepare(
        "UPDATE step_runs SET state = 'error', error = ? WHERE run_id = ? AND step_id = ? AND state = 'running'",
      ).run(`${code}: ${message}`, run.id, step.id);
      audit(db, {
        actor: `workflow:${run.workflow_id}`,
        action: "workflow.run",
        target_type: "step_run",
        target_id: `${run.id}/${step.id}`,
        payload: { step: step.id, action: step.action },
        result: { ok: false, error: code },
      });
    });
  };
  try {
    const action = step.action;
    if (action.type === "dispatch_role") {
      const roleId = action.role ?? "";
      const role = db
        .prepare("SELECT id, name, system_prompt FROM roles WHERE name = ? OR id = ?")
        .get(roleId, roleId) as
        | { id: string; name: string; system_prompt: string }
        | undefined;
      if (!role) throw new Error(`role '${roleId}' not found`);
      const agentId = pickAgentForStep(db, step.agent_kind, run.id, step.id);
      const agent = getAgentById(db, agentId)!;
      const input = threadContext(db, run.thread_id, run.id, step.input_from);
      const adapter = resolveAdapter(step.agent_kind);
      registerInFlight(run.id, agentId, step.agent_kind);
      let result: { text: string };
      try {
        result = await adapter.invoke(agent, composePrompt(role, input), {
          threadId: run.thread_id,
          runId: run.id,
          stepId: step.id,
          roleId: role.name,
        });
      } finally {
        unregisterInFlight(run.id, agentId, step.agent_kind);
      }
      // cancel-or-closed re-check after the await (F1/F9): no side effects may
      // land on a cancelled run or a closed thread
      if (isCancelled(db, run.id)) {
        tx(db, () => {
          db.prepare(
            "UPDATE step_runs SET state = 'cancelled', error = 'cancelled after invoke' WHERE run_id = ? AND step_id = ? AND state = 'running'",
          ).run(run.id, step.id);
        });
        return;
      }
      tx(db, () => {
        // provenance stores the role *id* (author_role_id CHECK requires role_ prefix)
        const postId = runPost(db, run.id, run.thread_id, role.id, result.text, step.id);
        db.prepare(
          "UPDATE step_runs SET state = 'ok', output_json = ? WHERE run_id = ? AND step_id = ? AND state = 'running'",
        ).run(JSON.stringify({ post_id: postId }), run.id, step.id);
        audit(db, {
          actor: `workflow:${run.workflow_id}`,
          action: "workflow.run",
          target_type: "step_run",
          target_id: `${run.id}/${step.id}`,
          payload: { step: step.id, action: action, agent_id: agentId },
          result: { ok: true },
        });
      });
    } else if (action.type === "write_post") {
      const body = action.body ?? "";
      if (!body) throw new Error("write_post requires action.body");
      tx(db, () => {
        const postId = runPost(db, run.id, run.thread_id, null, body, step.id);
        db.prepare(
          "UPDATE step_runs SET state = 'ok', output_json = ? WHERE run_id = ? AND step_id = ? AND state = 'running'",
        ).run(JSON.stringify({ post_id: postId }), run.id, step.id);
      });
    } else if (action.type === "call_http") {
      throw new Error("call_http rejected: owner allowlist is unconfigured in v1.0 (Q5)");
    } else {
      throw new Error(`unsupported_action: '${action.type}' (v1.0 supports dispatch_role/write_post, 决-9)`);
    }
  } catch (e) {
    if (e instanceof ApiError) {
      markError(e.code, e.message);
    } else {
      const msg = String(e instanceof Error ? e.message : e);
      markError(msg.startsWith("unsupported_action") || msg.startsWith("call_http rejected") ? msg.split(":")[0]! : "step_failed", msg);
    }
  }
  void dag;
  void idempotencyKey;
}

function settleRun(db: Database, runId: string, dag: Dag): void {
  const counts = db
    .prepare(
      `SELECT state, COUNT(*) AS n FROM step_runs WHERE run_id = ? GROUP BY state`,
    )
    .all(runId) as unknown as Array<{ state: string; n: number }>;
  const by = Object.fromEntries(counts.map((c) => [c.state, c.n])) as Record<string, number>;
  const total = dag.steps.length;
  const terminal = (by["ok"] ?? 0) + (by["error"] ?? 0) + (by["skipped"] ?? 0) + (by["cancelled"] ?? 0);
  if (terminal < total) return; // still in flight (e.g. dependency wave pending)
  const to = (by["error"] ?? 0) > 0 ? "failed" : "succeeded";
  tx(db, () => {
    db.prepare("UPDATE workflow_runs SET state = ? WHERE id = ? AND state = 'running'").run(to, runId);
    audit(db, {
      actor: `workflow:${runId}`,
      action: "workflow.run",
      target_type: "workflow_run",
      target_id: runId,
      payload: { settled: to },
      result: to === "succeeded" ? { ok: true } : { ok: false, error: "settled_with_errors" },
    });
  });
}

function failRun(db: Database, runId: string, code: string, message: string): void {
  tx(db, () => {
    db.prepare("UPDATE workflow_runs SET state = 'failed' WHERE id = ? AND state IN ('pending', 'running')").run(runId);
    audit(db, {
      actor: `workflow:${runId}`,
      action: "workflow.run",
      target_type: "workflow_run",
      target_id: runId,
      payload: { error: code, message },
      result: { ok: false, error: code },
    });
  });
}

// ---------------------------------------------------------------------------
// crash recovery (AC-4)
// ---------------------------------------------------------------------------

export interface RecoveryReport {
  /** runs in pending|running at open time (mixed pre-recovery state). */
  nonTerminalRuns: number;
  /** steps still pending (will re-run from scratch). */
  pendingSteps: number;
  /** interrupted 'running' steps flipped to skipped — awaiting owner resume --force. */
  skippedAfterRecovery: number;
}

/**
 * Startup sweep (§I.1 step 4): mark 'running' steps as 'skipped' — their side
 * effects are non-idempotent (adapter invoke), so they wait for owner
 * `workflow run resume --force`; 'pending' steps re-run from scratch. Runs stay
 * running/pending and drain via resumeEngine once the server listens.
 * Each skip writes a workflow.recover audit row (AC-3: system transitions are
 * writes too).
 */
export function recoverWorkflowRuns(db: Database): RecoveryReport {
  const nonTerminalRuns = (
    db.prepare("SELECT id FROM workflow_runs WHERE state IN ('pending', 'running')").all() as unknown[]
  ).length;
  const pendingSteps = (
    db.prepare("SELECT id FROM step_runs WHERE state = 'pending'").all() as unknown[]
  ).length;
  const interrupted = db
    .prepare(
      "SELECT id, run_id, step_id FROM step_runs WHERE state = 'running'",
    )
    .all() as unknown as Array<{ id: string; run_id: string; step_id: string }>;
  let skippedAfterRecovery = 0;
  if (interrupted.length > 0) {
    tx(db, () => {
      for (const r of interrupted) {
        db.prepare("UPDATE step_runs SET state = 'skipped', error = 'interrupted by crash; owner resume --force re-runs or accepts' WHERE id = ?").run(r.id);
        audit(db, {
          actor: "root",
          action: "workflow.recover",
          target_type: "step_run",
          target_id: `${r.run_id}/${r.step_id}`,
          payload: { run_id: r.run_id, step_id: r.step_id, from: "running", to: "skipped" },
          result: { ok: true },
        });
        skippedAfterRecovery++;
      }
    });
  }
  return { nonTerminalRuns, pendingSteps, skippedAfterRecovery };
}

/** Owner resume: re-queue skipped steps as pending (--force gate is in the route/CLI). */
export function resumeSkippedSteps(db: Database, runId: string): number {
  const n = tx(
    db,
    () =>
      Number(
        db
          .prepare(
            "UPDATE step_runs SET state = 'pending', error = NULL WHERE run_id = ? AND state = 'skipped'",
          )
          .run(runId).changes,
      ),
  );
  if (n > 0) scheduleRun(db, runId);
  return n;
}

// ---------------------------------------------------------------------------
// owner cancel (§S) — audited by the caller; engine applies the transition
// ---------------------------------------------------------------------------

export function cancelRun(db: Database, runId: string): { cancelled: boolean; steps: number } {
  const run = db.prepare("SELECT state FROM workflow_runs WHERE id = ?").get(runId) as
    | { state: string }
    | undefined;
  if (!run) throw new ApiError(404, "run_not_found", `workflow run '${runId}' does not exist`);
  if (run.state === "succeeded" || run.state === "failed" || run.state === "cancelled") {
    return { cancelled: false, steps: 0 };
  }
  // abort in-flight adapter invocations (F1): owner cancel must leave no
  // unauthorized side effects. runStep re-checks isCancelled after the await.
  for (const { agentId, kind } of inFlightFor(runId)) {
    try {
      resolveAdapter(kind).cancel(agentId);
    } catch {
      /* adapter gone — the post-await re-check still gates side effects */
    }
  }
  const steps = tx(db, () => {
    db.prepare("UPDATE workflow_runs SET state = 'cancelled' WHERE id = ?").run(runId);
    const n = Number(
      db
        .prepare(
          "UPDATE step_runs SET state = 'cancelled' WHERE run_id = ? AND state IN ('pending', 'running')",
        )
        .run(runId).changes,
    );
    return n;
  });
  return { cancelled: true, steps };
}

export { parseDag };
