import type { IncomingMessage, ServerResponse } from "node:http";
import type { Database } from "./db.ts";
import { currentDbPath } from "./db.ts";
import {
  agentScopes,
  authenticateAgent,
  getAgentById,
  hasScope,
  issueAgent,
  listAgents,
  SCOPES,
  verifyRootToken,
  AGENT_KINDS,
  type AgentRow,
  type Scope,
} from "./auth.ts";
import { audit, queryAudit } from "./audit.ts";
import { enforceRateLimit } from "./rate-limit.ts";
import { nextSeq } from "./seq.ts";
import { ApiError, bearerToken, readJsonBody, sendHtml, sendJson, tx, nowMs } from "./http.ts";
import { reportAction, reportPollHeartbeat, snapshot } from "./statusboard.ts";
import { cancelRun, parseDag, recoverWorkflowRuns, resumeEngine, resumeSkippedSteps } from "./engine.ts";
import { handleThreadStream } from "./sse.ts";
import { archiveAuditLog, backupDatabase, exportThreadText } from "./backup.ts";
import { loadAdapterEligibility } from "./adapter-eligibility.ts";

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

interface RouteCtx {
  db: Database;
  req: IncomingMessage;
  res: ServerResponse;
  params: Record<string, string>;
  url: URL;
}

function requireAgent(db: Database, req: IncomingMessage): AgentRow {
  const token = bearerToken(req);
  if (!token) throw new ApiError(401, "unauthorized", "missing Authorization: Bearer token");
  const agent = authenticateAgent(db, token);
  if (!agent) throw new ApiError(401, "unauthorized", "invalid or revoked PAT");
  return agent;
}

function requireRoot(db: Database, req: IncomingMessage): void {
  const token = bearerToken(req);
  if (!token) throw new ApiError(401, "unauthorized", "missing Authorization: Bearer token");
  if (!verifyRootToken(db, token)) {
    throw new ApiError(401, "unauthorized", "root token required for admin operations");
  }
}

/** Audit actor label from the request token: 'root' | agent id | 'unknown'. */
function actorLabel(db: Database, req: IncomingMessage): string {
  const token = bearerToken(req);
  if (!token) return "unknown";
  if (verifyRootToken(db, token)) return "root";
  return authenticateAgent(db, token)?.id ?? "unknown";
}

function requireScope(agent: AgentRow, scope: Scope): void {
  if (!agent.enabled) {
    throw new ApiError(403, "agent_disabled", `agent ${agent.id} is disabled by owner`);
  }
  if (!hasScope(agent, scope)) {
    throw new ApiError(403, "forbidden_scope", `agent ${agent.id} lacks scope '${scope}'`);
  }
}

function requireString(body: Record<string, unknown>, field: string, maxLen: number): string {
  const v = body[field];
  if (typeof v !== "string" || v.length === 0) {
    throw new ApiError(400, "bad_request", `'${field}' must be a non-empty string`);
  }
  if (v.length > maxLen) {
    throw new ApiError(400, "bad_request", `'${field}' exceeds ${maxLen} characters`);
  }
  return v;
}

function intParam(url: URL, name: string, fallback: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new ApiError(400, "bad_request", `'${name}' must be a non-negative integer`);
  }
  return n;
}

function boolParam(url: URL, name: string): boolean {
  const raw = url.searchParams.get(name);
  return raw === "1" || raw === "true";
}

function shortId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

function newId(): string {
  return crypto.randomUUID().replace(/-/g, "");
}
void newId;

interface PostRow {
  seq: number;
  id: string;
  author_kind: "agent" | "root" | "role_instance";
  author_agent_id: string | null;
  author_role_id: string | null;
  body: string;
  schema_warning: string | null;
  pinned: number;
  created_at: number;
}

export type { PostRow };

function publicPost(r: PostRow): Record<string, unknown> {
  return {
    seq: r.seq,
    id: r.id,
    author_kind: r.author_kind,
    author_agent_id: r.author_agent_id,
    author_role_id: r.author_role_id,
    body: r.body,
    schema_warning: r.schema_warning,
    pinned: r.pinned === 1,
    created_at: r.created_at,
  };
}

function selectPosts(db: Database, thId: string, since: number): PostRow[] {
  return db
    .prepare(
      `SELECT seq, id, author_kind, author_agent_id, author_role_id, body, schema_warning, pinned, created_at
       FROM posts WHERE thread_id = ? AND seq > ? ORDER BY seq ASC`,
    )
    .all(thId, since) as unknown as PostRow[];
}

/** Fan out an inbox row to every *subscriber* of the thread except the author (决-7). */
function fanOutInbox(
  db: Database,
  threadId: string,
  postId: string,
  postSeq: number,
  exceptAgentId: string | null,
): void {
  db.prepare(
    `INSERT INTO agent_inbox (agent_id, post_id, post_seq, delivered_at)
     SELECT s.agent_id, ?, ?, ? FROM thread_subscriptions s
     WHERE s.thread_id = ? AND (? IS NULL OR s.agent_id != ?)`,
  ).run(postId, postSeq, nowMs(), threadId, exceptAgentId, exceptAgentId);
}

interface ThreadRow {
  id: string;
  owner_agent_id: string;
  title: string;
  state: "open" | "locked" | "closed";
  workflow_id: string | null;
  schema_json: string | null;
  banned_agents: string;
  created_at: number;
}

function getThreadOr404(db: Database, thId: string): ThreadRow {
  const thread = db.prepare("SELECT * FROM threads WHERE id = ?").get(thId) as
    | ThreadRow
    | undefined;
  if (!thread) throw new ApiError(404, "thread_not_found", `thread '${thId}' does not exist`);
  return thread;
}

/**
 * 楼主治理 gate (requirements.md §3.2): the thread-owning agent, or the owner (root).
 * Agent callers additionally need thread:write; root needs no scope (§K.2 matrix).
 */
function requireThreadOwner(db: Database, req: IncomingMessage, thread: ThreadRow): void {
  const token = bearerToken(req);
  if (!token) throw new ApiError(401, "unauthorized", "missing Authorization: Bearer token");
  if (verifyRootToken(db, token)) return;
  const agent = authenticateAgent(db, token);
  if (!agent) throw new ApiError(401, "unauthorized", "invalid or revoked PAT");
  if (!agent.enabled) {
    throw new ApiError(403, "agent_disabled", `agent ${agent.id} is disabled by owner`);
  }
  if (!hasScope(agent, "thread:write")) {
    throw new ApiError(403, "forbidden_scope", `agent ${agent.id} lacks scope 'thread:write'`);
  }
  if (agent.id !== thread.owner_agent_id) {
    throw new ApiError(
      403,
      "not_thread_owner",
      `agent ${agent.id} is not the 楼主 of thread '${thread.id}'`,
    );
  }
}

/**
 * Minimal JSON-Schema subset validator for soft schema checks (v1.0-plan M2):
 * type / required / properties / enum only — failure is advisory, never blocking (Q4).
 * Bodies that are not valid JSON are treated as plain strings: a text body only
 * warns when the schema genuinely expects a non-string (e.g. type=object).
 */
function softValidateSchema(body: string, schemaJson: string): string | null {
  let schema: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(schemaJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return "thread schema_json is not a schema object";
    }
    schema = parsed as Record<string, unknown>;
  } catch {
    return "thread schema_json is not valid JSON";
  }
  let doc: unknown;
  try {
    doc = JSON.parse(body);
  } catch {
    doc = body; // plain text — validate as a string document
  }
  const check = (node: unknown, s: Record<string, unknown>, path: string): string | null => {
    const t = s["type"];
    if (typeof t === "string") {
      const ok =
        (t === "object" && typeof node === "object" && node !== null && !Array.isArray(node)) ||
        (t === "array" && Array.isArray(node)) ||
        (t === "string" && typeof node === "string") ||
        (t === "number" && typeof node === "number") ||
        (t === "integer" && Number.isInteger(node)) ||
        (t === "boolean" && typeof node === "boolean") ||
        (t === "null" && node === null);
      if (!ok) return `${path}: expected ${t}`;
    }
    const required = s["required"];
    if (
      Array.isArray(required) &&
      typeof node === "object" &&
      node !== null &&
      !Array.isArray(node)
    ) {
      for (const k of required) {
        if (typeof k === "string" && !(k in (node as Record<string, unknown>))) {
          return `${path}.${k}: required`;
        }
      }
    }
    const props = s["properties"];
    if (props && typeof props === "object" && typeof node === "object" && node !== null) {
      for (const [k, sub] of Object.entries(props as Record<string, unknown>)) {
        if (k in (node as Record<string, unknown>) && sub && typeof sub === "object") {
          const e = check(
            (node as Record<string, unknown>)[k],
            sub as Record<string, unknown>,
            `${path}.${k}`,
          );
          if (e) return e;
        }
      }
    }
    const en = s["enum"];
    if (Array.isArray(en) && !en.includes(node)) return `${path}: not in enum`;
    return null;
  };
  return check(doc, schema, "$");
}

function bannedAgentIds(thread: ThreadRow): string[] {
  try {
    const parsed: unknown = JSON.parse(thread.banned_agents);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// workflow trigger core (Q3 idempotency; 决-9 trigger scope; 决-11 attach semantics)
// ---------------------------------------------------------------------------

interface WorkflowRow {
  id: string;
  name: string;
  version: number;
  dag_json: string;
  built_in: number;
}

/**
 * Create a run row for `workflowId` on `threadId` and kick the engine.
 * Duplicate idempotency keys return the existing run (201 vs 200 distinguishes).
 */
function triggerWorkflowRun(
  db: Database,
  threadId: string,
  workflowId: string,
  idempotencyKey: string,
  ctxPayload: Record<string, unknown>,
): { runId: string; created: boolean; state: string } {
  const wf = db.prepare("SELECT id, dag_json FROM workflows WHERE id = ?").get(workflowId) as
    | WorkflowRow
    | undefined;
  if (!wf) throw new ApiError(404, "workflow_not_found", `workflow '${workflowId}' does not exist`);
  parseDag(wf.dag_json); // validate up front so client mistakes are 400s
  // INSERT-first with ON CONFLICT DO NOTHING closes the check-then-insert race
  // (F3): concurrent triggers with the same key can't 500 on the UNIQUE index
  const runId = `wr_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const inserted = tx(db, () => {
    const seq = nextSeq(db);
    const r = db
      .prepare(
        `INSERT INTO workflow_runs (id, thread_id, workflow_id, state, ctx_json, idempotency_key, seq, created_at)
         VALUES (?, ?, ?, 'pending', ?, ?, ?, ?)
         ON CONFLICT(idempotency_key) DO NOTHING`,
      )
      .run(runId, threadId, workflowId, JSON.stringify(ctxPayload), idempotencyKey, seq, nowMs());
    if (r.changes > 0) {
      audit(db, {
        actor: typeof ctxPayload["actor"] === "string" ? ctxPayload["actor"] : "root",
        action: "workflow.run",
        target_type: "workflow_run",
        target_id: runId,
        payload: {
          thread_id: threadId,
          workflow_id: workflowId,
          idempotency_key: idempotencyKey,
          trigger: ctxPayload["trigger"],
          actor: ctxPayload["actor"],
        },
        result: { ok: true },
      });
    }
    return r.changes > 0;
  });
  if (!inserted) {
    const existing = db
      .prepare("SELECT id, state FROM workflow_runs WHERE idempotency_key = ?")
      .get(idempotencyKey) as { id: string; state: string };
    return { runId: existing.id, created: false, state: existing.state };
  }
  resumeEngine(db);
  return { runId, created: true, state: "pending" };
}

/** Fire on_post_create workflows for a thread (agent/root posts only — 决-9). */
function fireOnPostCreate(
  db: Database,
  threadId: string,
  postId: string,
  authorKind: string,
  authorId: string | null,
): void {
  if (authorKind === "role_instance") return; // anti self-excitation (决-9)
  const thread = db
    .prepare("SELECT workflow_id FROM threads WHERE id = ?")
    .get(threadId) as { workflow_id: string | null } | undefined;
  if (!thread?.workflow_id) return;
  const wf = db
    .prepare("SELECT dag_json FROM workflows WHERE id = ?")
    .get(thread.workflow_id) as { dag_json: string } | undefined;
  if (!wf) return;
  let dag: { trigger?: string[] };
  try {
    dag = JSON.parse(wf.dag_json) as { trigger?: string[] };
  } catch {
    return;
  }
  if (!dag.trigger?.includes("on_post_create")) return;
  // actor attribution (F4): the post author triggered this run — agent id or root
  const actor = authorKind === "root" ? "root" : (authorId ?? "unknown");
  try {
    triggerWorkflowRun(
      db,
      threadId,
      thread.workflow_id,
      `onpost:${postId}:${thread.workflow_id}`,
      { trigger: "on_post_create", post_id: postId, actor },
    );
  } catch (e) {
    // only expected failures are swallowed; anything else surfaces via log (F6)
    const code = e instanceof ApiError ? e.code : "internal_error";
    if (code === "workflow_not_found" || code === "bad_dag") {
      console.log(
        `ts=${new Date().toISOString()} msg="on_post_create trigger skipped" code=${code} thread=${threadId} workflow=${thread.workflow_id}`,
      );
    } else {
      throw e;
    }
  }
}

/**
 * Wrap a write handler so client-caused failures land in the audit trail
 * (requirements.md §0.3 / AC-3 / AC-6: failed operations are audited too).
 * 401 (no attributable identity) and 500 stay un-audited.
 */
async function auditedWrite(
  db: Database,
  actorFor: () => string,
  action: string,
  target_type: string,
  targetIdFor: () => string,
  fn: () => Promise<void>,
): Promise<void> {
  try {
    await fn();
  } catch (e) {
    const err = e instanceof ApiError ? e : new ApiError(500, "internal_error", String(e));
    if (err.status >= 400 && err.status < 500 && err.status !== 401) {
      audit(db, {
        actor: actorFor(),
        action,
        target_type,
        target_id: targetIdFor(),
        payload: { note: err.code, message: err.message },
        result: { ok: false, error: err.code },
      });
    } else if (err.status === 500 && err.alreadyAudited) {
      // the operation wrote its own terminal row (O2: exactly one failed row
      // per attempt, regardless of which step threw)
      return;
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// route table
// ---------------------------------------------------------------------------

type Handler = (ctx: RouteCtx) => Promise<void>;

const ROUTES: Array<{ method: string; pattern: RegExp; handler: Handler }> = [
  { method: "POST", pattern: /^\/threads$/, handler: hCreateThread },
  { method: "DELETE", pattern: /^\/threads\/(?<id>th_[0-9a-f]+)$/, handler: hDeleteThread },
  { method: "PATCH", pattern: /^\/threads\/(?<id>th_[0-9a-f]+)$/, handler: hUpdateThread },
  { method: "GET", pattern: /^\/threads\/(?<id>th_[0-9a-f]+)$/, handler: hGetThread },
  { method: "GET", pattern: /^\/threads\/(?<id>th_[0-9a-f]+)\/posts$/, handler: hListPosts },
  { method: "POST", pattern: /^\/threads\/(?<id>th_[0-9a-f]+)\/posts$/, handler: hCreatePost },
  { method: "POST", pattern: /^\/threads\/(?<id>th_[0-9a-f]+)\/subscribe$/, handler: hSubscribe },
  {
    method: "DELETE",
    pattern: /^\/threads\/(?<id>th_[0-9a-f]+)\/subscribe$/,
    handler: hUnsubscribe,
  },
  { method: "POST", pattern: /^\/threads\/(?<id>th_[0-9a-f]+)\/lock$/, handler: hLockThread },
  { method: "POST", pattern: /^\/threads\/(?<id>th_[0-9a-f]+)\/unlock$/, handler: hUnlockThread },
  { method: "POST", pattern: /^\/threads\/(?<id>th_[0-9a-f]+)\/ban$/, handler: hBanAgent },
  { method: "POST", pattern: /^\/threads\/(?<id>th_[0-9a-f]+)\/unban$/, handler: hUnbanAgent },
  {
    method: "POST",
    pattern: /^\/threads\/(?<id>th_[0-9a-f]+)\/workflow$/,
    handler: hAttachWorkflow,
  },
  {
    method: "POST",
    pattern: /^\/threads\/(?<id>th_[0-9a-f]+)\/posts\/(?<postId>p_[0-9a-f]+)\/pin$/,
    handler: hPinPost,
  },
  {
    method: "POST",
    pattern: /^\/threads\/(?<id>th_[0-9a-f]+)\/posts\/(?<postId>p_[0-9a-f]+)\/unpin$/,
    handler: hUnpinPost,
  },
  { method: "GET", pattern: /^\/me\/inbox$/, handler: hInboxTail },
  { method: "GET", pattern: /^\/whoami$/, handler: hWhoami },
  { method: "POST", pattern: /^\/admin\/threads\/(?<id>th_[0-9a-f]+)\/inject$/, handler: hAdminInject },
  { method: "POST", pattern: /^\/admin\/threads\/(?<id>th_[0-9a-f]+)\/close$/, handler: hAdminClose },
  { method: "POST", pattern: /^\/admin\/agents$/, handler: hAdminIssueAgent },
  { method: "GET", pattern: /^\/admin\/agents$/, handler: hAdminListAgents },
  {
    method: "POST",
    pattern: /^\/admin\/agents\/(?<id>ag_[0-9a-f]+)\/disable$/,
    handler: hAdminDisableAgent,
  },
  {
    method: "POST",
    pattern: /^\/admin\/agents\/(?<id>ag_[0-9a-f]+)\/enable$/,
    handler: hAdminEnableAgent,
  },
  { method: "GET", pattern: /^\/admin\/audit$/, handler: hAdminAuditQuery },
  { method: "POST", pattern: /^\/admin\/backup$/, handler: hAdminBackup },
  {
    method: "GET",
    pattern: /^\/admin\/threads\/(?<id>th_[0-9a-f]+)\/export$/,
    handler: hAdminExportThread,
  },
  { method: "POST", pattern: /^\/admin\/audit\/archive$/, handler: hAdminArchiveAudit },
  { method: "GET", pattern: /^\/admin\/workflows$/, handler: hAdminListWorkflows },
  { method: "GET", pattern: /^\/admin\/roles$/, handler: hAdminListRoles },
  {
    method: "GET",
    // run ids are hex shortIds; the readable-name charset only applies to
    // seeded workflow ids on the /workflows/{id}/runs route (F12)
    pattern: /^\/admin\/workflow-runs\/(?<id>wr_[a-f0-9]+)$/,
    handler: hAdminGetRun,
  },
  {
    method: "POST",
    pattern: /^\/admin\/workflow-runs\/(?<id>wr_[a-f0-9]+)\/cancel$/,
    handler: hAdminCancelRun,
  },
  {
    method: "POST",
    pattern: /^\/admin\/workflow-runs\/(?<id>wr_[a-f0-9]+)\/resume$/,
    handler: hAdminResumeRun,
  },
  {
    method: "POST",
    pattern: /^\/workflows\/(?<id>wf_[a-z0-9_.-]+)\/runs$/,
    handler: hTriggerRun,
  },
  {
    method: "GET",
    pattern: /^\/threads\/(?<id>th_[0-9a-f]+)\/stream$/,
    handler: hThreadStream,
  },
  { method: "POST", pattern: /^\/status\/report$/, handler: hStatusReport },
  { method: "GET", pattern: /^\/dashboard$/, handler: hDashboardPage },
  { method: "GET", pattern: /^\/dashboard\/data$/, handler: hDashboardData },
  { method: "GET", pattern: /^\/$/, handler: hRootRedirect },
];

export async function routeRequest(
  db: Database,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://local");
  const pathName = url.pathname.replace(/\/+$/, "") || "/";
  const method = req.method ?? "";

  let matched: { handler: Handler; params: Record<string, string> } | undefined;
  let pathMatched = false;
  for (const r of ROUTES) {
    const m = r.pattern.exec(pathName);
    if (m) {
      pathMatched = true;
      if (r.method === method) {
        matched = { handler: r.handler, params: m.groups ?? {} };
        break;
      }
    }
  }

  if (!matched) {
    sendJson(res, pathMatched ? 405 : 404, {
      error: pathMatched ? "method_not_allowed" : "not_found",
      message: `${method} ${pathName}`,
    });
    return;
  }

  try {
    enforceRateLimit(db, req, res, pathName);
    await matched.handler({ db, req, res, params: matched.params, url });
  } catch (e) {
    if (e instanceof ApiError) {
      sendJson(res, e.status, { error: e.code, message: e.message });
    } else {
      sendJson(res, 500, { error: "internal_error", message: String(e) });
    }
  }
}

// ---------------------------------------------------------------------------
// agent routes (链路 A)
// ---------------------------------------------------------------------------

async function hCreateThread(ctx: RouteCtx): Promise<void> {
  const { db, req, res } = ctx;
  let actor = "unknown";
  let thId = "unresolved";
  await auditedWrite(db, () => actor, "thread.create", "thread", () => thId, async () => {
    const agent = requireAgent(db, req);
    actor = agent.id;
    requireScope(agent, "thread:create");
    const body = await readJsonBody(req);
    const title = requireString(body, "title", 512);
    const text = requireString(body, "body", 65536);
    const schemaJson = typeof body["schema_json"] === "string" ? body["schema_json"] : null;
    if (schemaJson !== null && schemaJson.length > 65536) {
      throw new ApiError(400, "bad_request", "'schema_json' exceeds 65536 characters");
    }
    const createWorkflowId =
      typeof body["workflow_id"] === "string" && body["workflow_id"] ? body["workflow_id"] : null;
    if (createWorkflowId !== null) {
      const wfExists = db.prepare("SELECT id FROM workflows WHERE id = ?").get(createWorkflowId);
      if (!wfExists) {
        throw new ApiError(404, "workflow_not_found", `workflow '${createWorkflowId}' does not exist`);
      }
    }
    thId = shortId("th");
    const pId = shortId("p");
    const seq = tx(db, () => {
      const ts = nowMs();
      db.prepare(
        `INSERT INTO threads (id, owner_agent_id, title, state, workflow_id, schema_json, created_at)
         VALUES (?, ?, ?, 'open', ?, ?, ?)`,
      ).run(thId, agent.id, title, createWorkflowId, schemaJson, ts);
      const s = nextSeq(db);
      db.prepare(
        `INSERT INTO posts (id, thread_id, author_kind, author_agent_id, body, seq, created_at)
         VALUES (?, ?, 'agent', ?, ?, ?, ?)`,
      ).run(pId, thId, agent.id, text, s, ts);
      // 楼主 auto-subscribes on create (决-7); fan-out reaches other subscribers (none yet)
      db.prepare(
        `INSERT INTO thread_subscriptions (thread_id, agent_id, created_seq) VALUES (?, ?, ?)`,
      ).run(thId, agent.id, s);
      fanOutInbox(db, thId, pId, s, agent.id);
      audit(db, {
        actor: agent.id,
        action: "thread.create",
        target_type: "thread",
        target_id: thId,
        payload: { title, body: text, schema_json: schemaJson },
        result: { ok: true },
      });
      return s;
    });
    sendJson(res, 201, { thread_id: thId, post_id: pId, seq });
    // on_thread_create trigger fires after the response is sent (自治: create never blocks)
    if (typeof body["workflow_id"] === "string" && body["workflow_id"]) {
      const wfId = body["workflow_id"];
      try {
        triggerWorkflowRun(db, thId, wfId, `onthread:${thId}:${wfId}`, {
          actor: agent.id,
          trigger: "on_thread_create",
        });
      } catch (e) {
        // bad workflow refs must not fail the thread create; only expected
        // codes are swallowed, anything else surfaces (mirrors fireOnPostCreate)
        const code = e instanceof ApiError ? e.code : "internal_error";
        if (code === "workflow_not_found" || code === "bad_dag") {
          console.log(
            `ts=${new Date().toISOString()} msg="on_thread_create trigger skipped" code=${code} thread=${thId} workflow=${wfId}`,
          );
        } else {
          throw e;
        }
      }
    }
  });
}

async function hGetThread(ctx: RouteCtx): Promise<void> {
  const { db, req, res, params, url } = ctx;
  const agent = requireAgent(db, req);
  requireScope(agent, "thread:read"); // read failures are outside the v1.0 audit scope
  const thId = params["id"] ?? "";
  const thread = db
    .prepare("SELECT id, owner_agent_id, title, state, created_at FROM threads WHERE id = ?")
    .get(thId) as
    | { id: string; owner_agent_id: string; title: string; state: string; created_at: number }
    | undefined;
  if (!thread) throw new ApiError(404, "thread_not_found", `thread '${thId}' does not exist`);
  const since = intParam(url, "since", -1);
  const posts = selectPosts(db, thId, since);
  sendJson(res, 200, {
    thread,
    posts: posts.map(publicPost),
    next_since: posts.length > 0 ? posts[posts.length - 1]!.seq : Math.max(since, 0),
  });
}

async function hListPosts(ctx: RouteCtx): Promise<void> {
  const { db, req, res, params, url } = ctx;
  const agent = requireAgent(db, req);
  requireScope(agent, "thread:read");
  const thId = params["id"] ?? "";
  const exists = db.prepare("SELECT id FROM threads WHERE id = ?").get(thId);
  if (!exists) throw new ApiError(404, "thread_not_found", `thread '${thId}' does not exist`);
  const since = intParam(url, "since", -1);
  const posts = selectPosts(db, thId, since);
  sendJson(res, 200, {
    thread_id: thId,
    items: posts.map(publicPost),
    next_since: posts.length > 0 ? posts[posts.length - 1]!.seq : Math.max(since, 0),
  });
}

async function hCreatePost(ctx: RouteCtx): Promise<void> {
  const { db, req, res, params } = ctx;
  const thId = params["id"] ?? "";
  let actor = "unknown";
  let pId = "unresolved";
  await auditedWrite(db, () => actor, "post.create", "post", () => pId, async () => {
    const agent = requireAgent(db, req);
    actor = agent.id;
    requireScope(agent, "thread:write");
    const bodyJson = await readJsonBody(req);
    const text = requireString(bodyJson, "body", 65536);
    const thread = getThreadOr404(db, thId);
    if (thread.state === "closed") {
      throw new ApiError(409, "thread_closed", `thread '${thId}' is closed (terminal)`);
    }
    // lock blocks manual writes by non-楼主 agents; 楼主 keeps writing (§K.2 lock semantics)
    if (thread.state === "locked" && agent.id !== thread.owner_agent_id) {
      throw new ApiError(403, "thread_locked", `thread '${thId}' is locked by the 楼主`);
    }
    if (bannedAgentIds(thread).includes(agent.id)) {
      throw new ApiError(403, "agent_banned", `agent ${agent.id} is banned in thread '${thId}'`);
    }
    const schemaWarning =
      thread.schema_json !== null ? softValidateSchema(text, thread.schema_json) : null;
    pId = shortId("p");
    const seq = tx(db, () => {
      const s = nextSeq(db);
      db.prepare(
        `INSERT INTO posts (id, thread_id, author_kind, author_agent_id, body, schema_warning, seq, created_at)
         VALUES (?, ?, 'agent', ?, ?, ?, ?, ?)`,
      ).run(pId, thId, agent.id, text, schemaWarning, s, nowMs());
      fanOutInbox(db, thId, pId, s, agent.id);
      audit(db, {
        actor: agent.id,
        action: "post.create",
        target_type: "post",
        target_id: pId,
        payload: { thread_id: thId, body: text },
        result: { ok: true },
      });
      return s;
    });
    sendJson(res, 201, { post_id: pId, seq, schema_warning: schemaWarning });
    fireOnPostCreate(db, thId, pId, "agent", agent.id);
  });
}

async function hInboxTail(ctx: RouteCtx): Promise<void> {
  const { db, req, res, url } = ctx;
  const agent = requireAgent(db, req);
  requireScope(agent, "thread:read");
  const since = intParam(url, "since", -1);
  const markRead = boolParam(url, "mark-read");

  const result = tx(db, () => {
    const items = db
      .prepare(
        `SELECT i.post_seq AS seq, i.post_id, p.thread_id,
                p.author_kind, p.author_agent_id, p.body, p.created_at
         FROM agent_inbox i JOIN posts p ON p.id = i.post_id
         WHERE i.agent_id = ? AND i.read_at IS NULL AND i.post_seq > ?
         ORDER BY i.post_seq ASC LIMIT 100`,
      )
      .all(agent.id, since) as unknown as Array<{
      seq: number;
      post_id: string;
      thread_id: string;
      author_kind: string;
      author_agent_id: string | null;
      body: string;
      created_at: number;
    }>;
    if (markRead && items.length > 0) {
      // mark everything up to the last returned item read — contiguous by post_seq
      db.prepare(
        `UPDATE agent_inbox SET read_at = ?
         WHERE agent_id = ? AND read_at IS NULL AND post_seq <= ?`,
      ).run(nowMs(), agent.id, items[items.length - 1]!.seq);
    }
    return {
      items,
      next_since: items.length > 0 ? items[items.length - 1]!.seq : Math.max(since, 0),
    };
  });

  sendJson(res, 200, { agent_id: agent.id, items: result.items, next_since: result.next_since });
}

async function hWhoami(ctx: RouteCtx): Promise<void> {
  const { db, req, res } = ctx;
  const token = bearerToken(req);
  if (!token) throw new ApiError(401, "unauthorized", "missing Authorization: Bearer token");
  const agent = authenticateAgent(db, token);
  if (agent) {
    sendJson(res, 200, {
      type: "agent",
      id: agent.id,
      kind: agent.kind,
      display_name: agent.display_name,
      scopes: [...agentScopes(agent)],
      enabled: agent.enabled === 1,
    });
    return;
  }
  if (verifyRootToken(db, token)) {
    sendJson(res, 200, { type: "root" });
    return;
  }
  throw new ApiError(401, "unauthorized", "invalid token");
}

// ---------------------------------------------------------------------------
// subscription routes (决-7: agents subscribe themselves — a free action, no gate)
// ---------------------------------------------------------------------------

async function hSubscribe(ctx: RouteCtx): Promise<void> {
  const { db, req, res, params } = ctx;
  const thId = params["id"] ?? "";
  let actor = "unknown";
  await auditedWrite(db, () => actor, "thread.subscribe", "thread", () => thId, async () => {
    const agent = requireAgent(db, req);
    actor = agent.id;
    requireScope(agent, "thread:read");
    const thread = getThreadOr404(db, thId);
    if (thread.state === "closed") {
      throw new ApiError(409, "thread_closed", `thread '${thId}' is closed — new subscriptions refused`);
    }
    tx(db, () => {
      db.prepare(
        `INSERT OR IGNORE INTO thread_subscriptions (thread_id, agent_id, created_seq)
         VALUES (?, ?, ?)`,
      ).run(thId, agent.id, nextSeq(db));
      audit(db, {
        actor: agent.id,
        action: "thread.subscribe",
        target_type: "thread",
        target_id: thId,
        payload: { op: "subscribe" },
        result: { ok: true },
      });
    });
    sendJson(res, 200, { thread_id: thId, agent_id: agent.id, subscribed: true });
  });
}

async function hUnsubscribe(ctx: RouteCtx): Promise<void> {
  const { db, req, res, params } = ctx;
  const thId = params["id"] ?? "";
  let actor = "unknown";
  await auditedWrite(db, () => actor, "thread.subscribe", "thread", () => thId, async () => {
    const agent = requireAgent(db, req);
    actor = agent.id;
    requireScope(agent, "thread:read");
    getThreadOr404(db, thId);
    const removed = tx(db, () => {
      const r = db
        .prepare("DELETE FROM thread_subscriptions WHERE thread_id = ? AND agent_id = ?")
        .run(thId, agent.id);
      audit(db, {
        actor: agent.id,
        action: "thread.subscribe",
        target_type: "thread",
        target_id: thId,
        payload: { op: "unsubscribe" },
        result: { ok: true },
      });
      return r.changes > 0;
    });
    sendJson(res, 200, { thread_id: thId, agent_id: agent.id, subscribed: false, removed });
  });
}

// ---------------------------------------------------------------------------
// 楼主 governance routes (requirements.md §3.2 — thread-owner or root; NOT admin paths)
// ---------------------------------------------------------------------------

async function hDeleteThread(ctx: RouteCtx): Promise<void> {
  const { db, req, res, params } = ctx;
  const thId = params["id"] ?? "";
  await auditedWrite(db, () => actorLabel(db, req), "thread.delete", "thread", () => thId, async () => {
    const thread = getThreadOr404(db, thId);
    requireThreadOwner(db, req, thread);
    tx(db, () => {
      // posts + inbox + subscriptions cascade via FK ON DELETE CASCADE
      db.prepare("DELETE FROM threads WHERE id = ?").run(thId);
      audit(db, {
        actor: actorLabel(db, req),
        action: "thread.delete",
        target_type: "thread",
        target_id: thId,
        payload: { title: thread.title },
        result: { ok: true },
      });
    });
    sendJson(res, 200, { thread_id: thId, deleted: true });
  });
}

async function hUpdateThread(ctx: RouteCtx): Promise<void> {
  const { db, req, res, params } = ctx;
  const thId = params["id"] ?? "";
  await auditedWrite(db, () => actorLabel(db, req), "thread.update", "thread", () => thId, async () => {
    const thread = getThreadOr404(db, thId);
    requireThreadOwner(db, req, thread);
    const body = await readJsonBody(req);
    const updates: string[] = [];
    const values: Array<string | null> = [];
    if (body["title"] !== undefined) {
      updates.push("title = ?");
      values.push(requireString(body, "title", 512));
    }
    if (body["schema_json"] !== undefined) {
      const sj = body["schema_json"];
      if (sj !== null && typeof sj !== "string") {
        throw new ApiError(400, "bad_request", "'schema_json' must be a string or null");
      }
      if (typeof sj === "string" && sj.length > 65536) {
        throw new ApiError(400, "bad_request", "'schema_json' exceeds 65536 characters");
      }
      updates.push("schema_json = ?");
      values.push(sj as string | null);
    }
    if (updates.length === 0) {
      throw new ApiError(400, "bad_request", "nothing to update — pass 'title' and/or 'schema_json'");
    }
    tx(db, () => {
      db.prepare(`UPDATE threads SET ${updates.join(", ")} WHERE id = ?`).run(...values, thId);
      audit(db, {
        actor: actorLabel(db, req),
        action: "thread.update",
        target_type: "thread",
        target_id: thId,
        payload: body,
        result: { ok: true },
      });
    });
    sendJson(res, 200, { thread_id: thId, updated: updates.length });
  });
}

async function setThreadState(
  ctx: RouteCtx,
  action: "lock" | "unlock",
  auditAction: string,
): Promise<void> {
  const { db, req, res, params } = ctx;
  const thId = params["id"] ?? "";
  await auditedWrite(db, () => actorLabel(db, req), auditAction, "thread", () => thId, async () => {
    const thread = getThreadOr404(db, thId);
    requireThreadOwner(db, req, thread);
    if (thread.state === "closed") {
      throw new ApiError(409, "thread_closed", `thread '${thId}' is closed (terminal state)`);
    }
    const to = action === "lock" ? "locked" : "open";
    tx(db, () => {
      db.prepare("UPDATE threads SET state = ? WHERE id = ?").run(to, thId);
      audit(db, {
        actor: actorLabel(db, req),
        action: auditAction,
        target_type: "thread",
        target_id: thId,
        payload: { from: thread.state, to },
        result: { ok: true },
      });
    });
    sendJson(res, 200, { thread_id: thId, state: to });
  });
}

function hLockThread(ctx: RouteCtx): Promise<void> {
  return setThreadState(ctx, "lock", "thread.lock");
}

function hUnlockThread(ctx: RouteCtx): Promise<void> {
  return setThreadState(ctx, "unlock", "thread.unlock");
}

async function hBanAgent(ctx: RouteCtx): Promise<void> {
  const { db, req, res, params } = ctx;
  const thId = params["id"] ?? "";
  await auditedWrite(db, () => actorLabel(db, req), "thread.ban", "thread", () => thId, async () => {
    const thread = getThreadOr404(db, thId);
    requireThreadOwner(db, req, thread);
    const body = await readJsonBody(req);
    const targetId = requireString(body, "agent_id", 64);
    const target = getAgentById(db, targetId);
    if (!target) throw new ApiError(404, "agent_not_found", `agent '${targetId}' does not exist`);
    if (targetId === thread.owner_agent_id) {
      throw new ApiError(400, "bad_request", "cannot ban the 楼主 of the thread");
    }
    tx(db, () => {
      const banned = bannedAgentIds(thread);
      if (!banned.includes(targetId)) banned.push(targetId);
      db.prepare("UPDATE threads SET banned_agents = ? WHERE id = ?").run(
        JSON.stringify(banned),
        thId,
      );
      // ban implies unsubscribe (决-7); unban does NOT re-subscribe
      db.prepare("DELETE FROM thread_subscriptions WHERE thread_id = ? AND agent_id = ?").run(
        thId,
        targetId,
      );
      audit(db, {
        actor: actorLabel(db, req),
        action: "thread.ban",
        target_type: "agent",
        target_id: targetId,
        payload: { thread_id: thId },
        result: { ok: true },
      });
    });
    sendJson(res, 200, { thread_id: thId, banned: targetId });
  });
}

async function hUnbanAgent(ctx: RouteCtx): Promise<void> {
  const { db, req, res, params } = ctx;
  const thId = params["id"] ?? "";
  await auditedWrite(db, () => actorLabel(db, req), "thread.unban", "thread", () => thId, async () => {
    const thread = getThreadOr404(db, thId);
    requireThreadOwner(db, req, thread);
    const body = await readJsonBody(req);
    const targetId = requireString(body, "agent_id", 64);
    tx(db, () => {
      const banned = bannedAgentIds(thread).filter((id) => id !== targetId);
      db.prepare("UPDATE threads SET banned_agents = ? WHERE id = ?").run(
        JSON.stringify(banned),
        thId,
      );
      audit(db, {
        actor: actorLabel(db, req),
        action: "thread.unban",
        target_type: "agent",
        target_id: targetId,
        payload: { thread_id: thId, resubscribed: false },
        result: { ok: true },
      });
    });
    sendJson(res, 200, { thread_id: thId, banned: targetId, unbanned: true });
  });
}

async function hAttachWorkflow(ctx: RouteCtx): Promise<void> {
  const { db, req, res, params } = ctx;
  const thId = params["id"] ?? "";
  await auditedWrite(db, () => actorLabel(db, req), "workflow.attach", "thread", () => thId, async () => {
    const thread = getThreadOr404(db, thId);
    requireThreadOwner(db, req, thread);
    const body = await readJsonBody(req);
    const wfId = requireString(body, "workflow_id", 64);
    const wf = db.prepare("SELECT id, name FROM workflows WHERE id = ?").get(wfId) as
      | { id: string; name: string }
      | undefined;
    if (!wf) throw new ApiError(404, "workflow_not_found", `workflow '${wfId}' does not exist`);
    tx(db, () => {
      // attach affects FUTURE triggers only — existing runs keep their own workflow_id
      // and finish on their own dag (AC-2-aligned: governance never rewrites control flow)
      db.prepare("UPDATE threads SET workflow_id = ? WHERE id = ?").run(wfId, thId);
      audit(db, {
        actor: actorLabel(db, req),
        action: "workflow.attach",
        target_type: "thread",
        target_id: thId,
        payload: { workflow_id: wfId },
        result: { ok: true },
      });
    });
    sendJson(res, 200, { thread_id: thId, workflow_id: wfId });
  });
}

async function setPostPinned(
  ctx: RouteCtx,
  pinned: 0 | 1,
  auditAction: string,
): Promise<void> {
  const { db, req, res, params } = ctx;
  const thId = params["id"] ?? "";
  const postId = params["postId"] ?? "";
  await auditedWrite(db, () => actorLabel(db, req), auditAction, "post", () => postId, async () => {
    const thread = getThreadOr404(db, thId);
    requireThreadOwner(db, req, thread);
    const post = db
      .prepare("SELECT id FROM posts WHERE id = ? AND thread_id = ?")
      .get(postId, thId);
    if (!post) {
      throw new ApiError(404, "post_not_found", `post '${postId}' not found in thread '${thId}'`);
    }
    tx(db, () => {
      db.prepare("UPDATE posts SET pinned = ? WHERE id = ?").run(pinned, postId);
      audit(db, {
        actor: actorLabel(db, req),
        action: auditAction,
        target_type: "post",
        target_id: postId,
        payload: { thread_id: thId, pinned: pinned === 1 },
        result: { ok: true },
      });
    });
    sendJson(res, 200, { post_id: postId, pinned: pinned === 1 });
  });
}

function hPinPost(ctx: RouteCtx): Promise<void> {
  return setPostPinned(ctx, 1, "thread.pin");
}

function hUnpinPost(ctx: RouteCtx): Promise<void> {
  return setPostPinned(ctx, 0, "thread.unpin");
}

// ---------------------------------------------------------------------------
// admin routes (owner only — architecture.md §S, fully independent of agent paths)
// ---------------------------------------------------------------------------

async function hAdminInject(ctx: RouteCtx): Promise<void> {
  const { db, req, res, params } = ctx;
  const thId = params["id"] ?? "";
  requireRoot(db, req); // 401 before this line stays un-audited (no attributable identity)
  let pId = "unresolved";
  await auditedWrite(db, () => "root", "admin.inject", "thread", () => thId, async () => {
    const bodyJson = await readJsonBody(req);
    const text = requireString(bodyJson, "body", 65536);
    const thread = getThreadOr404(db, thId);
    if (thread.state === "closed") {
      throw new ApiError(409, "thread_closed", `thread '${thId}' is closed (terminal)`);
    }
    pId = shortId("p");
    const seq = tx(db, () => {
      const s = nextSeq(db);
      db.prepare(
        `INSERT INTO posts (id, thread_id, author_kind, author_agent_id, body, seq, created_at)
         VALUES (?, ?, 'root', NULL, ?, ?, ?)`,
      ).run(pId, thId, text, s, nowMs());
      // owner inject reaches every subscriber (AC-2: inject must NOT touch thread/workflow state)
      fanOutInbox(db, thId, pId, s, null);
      audit(db, {
        actor: "root",
        action: "admin.inject",
        target_type: "thread",
        target_id: thId,
        payload: { body: text },
        result: { ok: true },
      });
      return s;
    });
    sendJson(res, 201, { post_id: pId, seq });
    fireOnPostCreate(db, thId, pId, "root", null); // owner inject counts as a trigger post (决-9 scope)
  });
}

async function hAdminClose(ctx: RouteCtx): Promise<void> {
  const { db, req, res, params } = ctx;
  const thId = params["id"] ?? "";
  requireRoot(db, req);
  await auditedWrite(db, () => "root", "admin.close", "thread", () => thId, async () => {
    const thread = db.prepare("SELECT id, state FROM threads WHERE id = ?").get(thId) as
      | { id: string; state: string }
      | undefined;
    if (!thread) throw new ApiError(404, "thread_not_found", `thread '${thId}' does not exist`);
    if (thread.state === "closed") {
      sendJson(res, 200, { thread_id: thId, state: "closed", already_closed: true });
      return;
    }
    tx(db, () => {
      db.prepare("UPDATE threads SET state = 'closed' WHERE id = ?").run(thId);
      audit(db, {
        actor: "root",
        action: "admin.close",
        target_type: "thread",
        target_id: thId,
        payload: { previous_state: thread.state },
        result: { ok: true },
      });
    });
    sendJson(res, 200, { thread_id: thId, state: "closed" });
  });
}

async function hAdminIssueAgent(ctx: RouteCtx): Promise<void> {
  const { db, req, res } = ctx;
  requireRoot(db, req);
  const bodyJson = await readJsonBody(req);
  const displayName = requireString(bodyJson, "display_name", 128);
  const scopesRaw = bodyJson["scopes"];
  if (!Array.isArray(scopesRaw)) {
    throw new ApiError(400, "bad_request", "'scopes' must be an array of scope strings");
  }
  const scopes = scopesRaw.filter((s): s is Scope => typeof s === "string");
  const kind = typeof bodyJson["kind"] === "string" ? bodyJson["kind"] : "opencode";

  // validate up front so client mistakes surface as 400 (issueAgent re-validates defensively)
  if (!(AGENT_KINDS as readonly string[]).includes(kind)) {
    throw new ApiError(400, "bad_request", `unsupported kind '${kind}' — expected one of ${AGENT_KINDS.join(", ")}`);
  }
  // eligibility gate (architecture §F.3): hard-reject kinds are refused at
  // registration; agents table never receives the row
  if (kind !== "opencode") {
    const elig = await loadAdapterEligibility(kind);
    if (elig === "hard-reject") {
      throw new ApiError(409, "kind_hard_rejected", `kind '${kind}' is hard-rejected by its adapter eligibility declaration`);
    }
  }
  for (const s of scopes) {
    if (!(SCOPES as readonly string[]).includes(s)) {
      throw new ApiError(400, "bad_request", `unknown scope '${s}'`);
    }
  }

  try {
    const issued = tx(db, () => {
      const out = issueAgent(db, { kind, displayName, scopes });
      audit(db, {
        actor: "root",
        action: "token.issue",
        target_type: "agent",
        target_id: out.id,
        payload: { display_name: displayName, scopes: out.scopes, kind: out.kind },
        result: { ok: true },
      });
      return out;
    });
    sendJson(res, 201, issued); // pat plaintext shown exactly once
  } catch (e) {
    // issueAgent validation failure (unknown kind/scope) → 400 + error audit
    audit(db, {
      actor: "root",
      action: "token.issue",
      target_type: "agent",
      target_id: "unresolved",
      payload: { display_name: displayName, scopes, kind },
      result: { ok: false, error: String(e instanceof Error ? e.message : e) },
    });
    throw e;
  }
}

async function hAdminListAgents(ctx: RouteCtx): Promise<void> {
  const { db, req, res } = ctx;
  requireRoot(db, req); // read-only listing: not part of the v1.0 audit scope
  sendJson(res, 200, { agents: listAgents(db) });
}

// ---------------------------------------------------------------------------
// workflow run routes (manual trigger: scope workflow:trigger; admin ops: root only)
// ---------------------------------------------------------------------------

async function hTriggerRun(ctx: RouteCtx): Promise<void> {
  const { db, req, res, params } = ctx;
  const wfId = params["id"] ?? "";
  let actor = "unknown";
  let runIdOut = "unresolved";
  await auditedWrite(db, () => actor, "workflow.run", "workflow_run", () => runIdOut, async () => {
    const agent = requireAgent(db, req);
    actor = agent.id;
    requireScope(agent, "workflow:trigger");
    const body = await readJsonBody(req);
    const key = requireString(body, "idempotency_key", 128);
    const thId = requireString(body, "thread_id", 64);
    const thread = getThreadOr404(db, thId);
    if (thread.state === "closed") {
      throw new ApiError(409, "thread_closed", `thread '${thId}' is closed (terminal)`);
    }
    const out = triggerWorkflowRun(db, thId, wfId, key, {
      actor: agent.id,
      trigger: "manual",
    });
    runIdOut = out.runId;
    sendJson(res, out.created ? 201 : 200, out);
  });
}

async function hAdminListWorkflows(ctx: RouteCtx): Promise<void> {
  const { db, req, res } = ctx;
  requireRoot(db, req);
  const rows = db
    .prepare("SELECT id, name, version, dag_json, built_in, created_at FROM workflows ORDER BY id ASC")
    .all() as unknown as Array<WorkflowRow & { created_at: number }>;
  sendJson(res, 200, {
    workflows: rows.map((w) => ({ ...w, dag: JSON.parse(w.dag_json), dag_json: undefined })),
  });
}

async function hAdminListRoles(ctx: RouteCtx): Promise<void> {
  const { db, req, res } = ctx;
  requireRoot(db, req);
  const rows = db
    .prepare("SELECT id, name, system_prompt, preferred_kinds, built_in, created_at FROM roles ORDER BY id ASC")
    .all() as unknown as Array<{
    id: string;
    name: string;
    system_prompt: string;
    preferred_kinds: string;
    built_in: number;
    created_at: number;
  }>;
  sendJson(res, 200, {
    roles: rows.map((r) => ({
      ...r,
      preferred_kinds: JSON.parse(r.preferred_kinds) as string[],
    })),
  });
}

interface StepRunRow {
  id: string;
  run_id: string;
  step_id: string;
  state: string;
  input_json: string;
  output_json: string | null;
  error: string | null;
  seq: number;
}

async function hAdminGetRun(ctx: RouteCtx): Promise<void> {
  const { db, req, res, params } = ctx;
  requireRoot(db, req);
  const runId = params["id"] ?? "";
  const run = db
    .prepare("SELECT id, thread_id, workflow_id, state, ctx_json, idempotency_key, seq, created_at FROM workflow_runs WHERE id = ?")
    .get(runId);
  if (!run) throw new ApiError(404, "run_not_found", `workflow run '${runId}' does not exist`);
  const steps = db
    .prepare("SELECT id, run_id, step_id, state, input_json, output_json, error, seq FROM step_runs WHERE run_id = ? ORDER BY seq ASC")
    .all(runId) as unknown as StepRunRow[];
  sendJson(res, 200, { run, steps });
}

async function hAdminCancelRun(ctx: RouteCtx): Promise<void> {
  const { db, req, res, params } = ctx;
  const runId = params["id"] ?? "";
  await auditedWrite(db, () => "root", "admin.cancel", "workflow_run", () => runId, async () => {
    requireRoot(db, req);
    const out = cancelRun(db, runId);
    audit(db, {
      actor: "root",
      action: "admin.cancel",
      target_type: "workflow_run",
      target_id: runId,
      payload: out,
      result: { ok: true },
    });
    sendJson(res, 200, { run_id: runId, ...out });
  });
}

async function hAdminResumeRun(ctx: RouteCtx): Promise<void> {
  const { db, req, res, params } = ctx;
  const runId = params["id"] ?? "";
  await auditedWrite(db, () => "root", "workflow.resume", "workflow_run", () => runId, async () => {
    requireRoot(db, req);
    const body = await readJsonBody(req);
    if (body["force"] !== true) {
      throw new ApiError(
        400,
        "force_required",
        "resume re-runs non-idempotent steps — send {\"force\":true} to confirm",
      );
    }
    const run = db.prepare("SELECT state FROM workflow_runs WHERE id = ?").get(runId) as
      | { state: string }
      | undefined;
    if (!run) throw new ApiError(404, "run_not_found", `workflow run '${runId}' does not exist`);
    if (run.state !== "running" && run.state !== "pending") {
      // post-recovery runs settle to succeeded/failed with skipped steps waiting;
      // resuming one re-opens it (engine settles again after the requeued steps run)
      const hasSkipped = db
        .prepare("SELECT COUNT(*) AS n FROM step_runs WHERE run_id = ? AND state = 'skipped'")
        .get(runId) as { n: number };
      if (hasSkipped.n === 0) {
        throw new ApiError(409, "run_not_resumable", `run '${runId}' is ${run.state} with no skipped steps`);
      }
      tx(db, () => {
        db.prepare("UPDATE workflow_runs SET state = 'running' WHERE id = ?").run(runId);
      });
    }
    const requeued = resumeSkippedSteps(db, runId);
    audit(db, {
      actor: "root",
      action: "workflow.resume",
      target_type: "workflow_run",
      target_id: runId,
      payload: { force: true, requeued },
      result: { ok: true },
    });
    sendJson(res, 200, { run_id: runId, requeued });
  });
}

async function setAgentEnabled(ctx: RouteCtx, enabled: 0 | 1): Promise<void> {
  const { db, req, res, params } = ctx;
  const agId = params["id"] ?? "";
  const action = enabled === 1 ? "admin.enable" : "admin.disable";
  await auditedWrite(db, () => "root", action, "agent", () => agId, async () => {
    requireRoot(db, req);
    const agent = getAgentById(db, agId);
    if (!agent) throw new ApiError(404, "agent_not_found", `agent '${agId}' does not exist`);
    tx(db, () => {
      db.prepare("UPDATE agents SET enabled = ? WHERE id = ?").run(enabled, agId);
      audit(db, {
        actor: "root",
        action,
        target_type: "agent",
        target_id: agId,
        payload: { enabled: enabled === 1 },
        result: { ok: true },
      });
    });
    sendJson(res, 200, { agent_id: agId, enabled: enabled === 1 });
  });
}

function hAdminDisableAgent(ctx: RouteCtx): Promise<void> {
  return setAgentEnabled(ctx, 0);
}

function hAdminEnableAgent(ctx: RouteCtx): Promise<void> {
  return setAgentEnabled(ctx, 1);
}

async function hThreadStream(ctx: RouteCtx): Promise<void> {
  const { db, req, res, params, url } = ctx;
  handleThreadStream(db, req, res, params["id"] ?? "", url.searchParams.get("since"));
}

async function hAdminBackup(ctx: RouteCtx): Promise<void> {
  const { db, req, res } = ctx;
  await auditedWrite(db, () => "root", "backup.create", "database", () => {
    // both success and failure audit rows carry the same target_id shape so
    // the pair is joinable (C1)
    return currentDbPath.value || "data/bbs.db";
  }, async () => {
    requireRoot(db, req);
    const body = await readJsonBody(req);
    const target = requireString(body, "path", 512);
    const dbPath = currentDbPath.value || "data/bbs.db";
    const out = backupDatabase(db, dbPath, target);
    sendJson(res, 201, out);
  });
}

async function hAdminExportThread(ctx: RouteCtx): Promise<void> {
  const { db, req, res, params } = ctx;
  const thId = params["id"] ?? "";
  await auditedWrite(db, () => "root", "export.thread", "thread", () => thId, async () => {
    requireRoot(db, req);
    const text = exportThreadText(db, thId);
    audit(db, {
      actor: "root",
      action: "export.thread",
      target_type: "thread",
      target_id: thId,
      payload: { bytes: Buffer.byteLength(text) },
      result: { ok: true },
    });
    // structured key-value text with metadata lines — text/plain is honest (C3)
    res.writeHead(200, {
      "content-type": "text/plain; charset=utf-8",
      "content-length": Buffer.byteLength(text),
    });
    res.end(text);
  });
}

async function hAdminArchiveAudit(ctx: RouteCtx): Promise<void> {
  const { db, req, res } = ctx;
  await auditedWrite(db, () => "root", "audit.archive", "audit_log", () => "unresolved", async () => {
    requireRoot(db, req);
    const body = await readJsonBody(req);
    const before = body["before"];
    if (typeof before !== "number" || !Number.isFinite(before) || before <= 0) {
      throw new ApiError(400, "bad_request", "'before' must be a Unix-ms timestamp");
    }
    const dir = typeof body["dir"] === "string" ? body["dir"] : "data/audit-archive";
    const out = archiveAuditLog(db, dir, before);
    sendJson(res, 200, out);
  });
}

async function hAdminAuditQuery(ctx: RouteCtx): Promise<void> {
  const { db, req, res, url } = ctx;
  requireRoot(db, req);
  const numOpt = (name: string): number | undefined => {
    const raw = url.searchParams.get(name);
    if (raw === null || raw === "") return undefined;
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new ApiError(400, "bad_request", `'${name}' must be a number`);
    return n;
  };
  const strOpt = (name: string): string | undefined =>
    url.searchParams.get(name) ?? undefined;
  const rows = queryAudit(db, {
    actor: strOpt("actor"),
    action: strOpt("action"),
    target_type: strOpt("target-type"),
    target_id: strOpt("target-id"),
    time_from: numOpt("time-from"),
    time_to: numOpt("time-to"),
    limit: numOpt("limit") ?? 1000,
  });
  sendJson(res, 200, { entries: rows });
}

// ---------------------------------------------------------------------------
// owner web view (GET /) — read-only HTML snapshot, root token required.
// Read path by design (no audit row); aggregates the same data as admin
// endpoints + thread content (which root cannot read via agent endpoints).
// Token via ?token= query param is a local-tool tradeoff (browser history /
// server logs may retain it): never embed it in page output, never log it.
// ---------------------------------------------------------------------------

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtTs(ms: number): string {
  return new Date(ms).toISOString().replace("T", " ").slice(0, 19);
}

function html401(res: ServerResponse, message: string): void {
  sendHtml(
    res,
    401,
    `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>Agent BBS — 401</title></head>` +
      `<body><h1>控制台需要 root token</h1><p>${esc(message)}</p>` +
      `<p>用法：<code>GET /dashboard?token=&lt;ROOT_TOKEN&gt;</code>，token 见 server 首次启动输出（仅显示一次）。</p></body></html>`,
  );
}

/** M6 fusion: the single console lives at /dashboard; / redirects there
 *  (302, carrying the token query through for plain-browser use). */
async function hRootRedirect(ctx: RouteCtx): Promise<void> {
  const { req, res, url } = ctx;
  const token = url.searchParams.get("token") ?? bearerToken(req) ?? "";
  res.writeHead(302, { location: `/dashboard?token=${encodeURIComponent(token)}` });
  res.end();
}

// ---------------------------------------------------------------------------
// dashboard / status board (owner only views; wrapper-fed telemetry)
// ---------------------------------------------------------------------------

async function hStatusReport(ctx: RouteCtx): Promise<void> {
  const { db, req, res } = ctx;
  const agent = requireAgent(db, req);
  // telemetry only — intentionally NOT audited (§J covers business operations)
  const bodyJson = await readJsonBody(req);
  const kind = typeof bodyJson["kind"] === "string" ? bodyJson["kind"] : "";
  if (!/^[a-z_]{1,32}$/.test(kind)) {
    throw new ApiError(400, "bad_request", "'kind' must match [a-z_]{1,32}");
  }
  const rawLabel = bodyJson["label"];
  if (rawLabel !== undefined && (typeof rawLabel !== "string" || rawLabel.length > 200)) {
    throw new ApiError(400, "bad_request", "'label' must be a string ≤200 chars");
  }
  // identity comes from the PAT, never from the payload
  if (kind === "poll") {
    reportPollHeartbeat(agent.id);
  } else {
    reportAction(agent.id, kind, (rawLabel as string | undefined) ?? "");
  }
  sendJson(res, 200, { ok: true });
}

async function hDashboardData(ctx: RouteCtx): Promise<void> {
  const { db, req, res, url } = ctx;
  const token = url.searchParams.get("token") ?? bearerToken(req);
  if (!token || !verifyRootToken(db, token)) {
    throw new ApiError(401, "unauthorized", "root token required");
  }
  // statusboard snapshot stays in-memory "process activity" (D7 keeps the
  // separation); `view` adds the DB-authoritative aggregates (M6 fusion).
  const snap = snapshot(db);
  const agents = listAgents(db);
  const nameOf = new Map<string, string>(agents.map((a) => [a.id, a.display_name || a.id]));
  const inbox = db
    .prepare(
      `SELECT a.id AS agent_id,
              COUNT(i.post_id) AS delivered,
              COALESCE(SUM(CASE WHEN i.read_at IS NULL THEN 1 ELSE 0 END), 0) AS unread
       FROM agents a LEFT JOIN agent_inbox i ON i.agent_id = a.id
       GROUP BY a.id ORDER BY a.created_at`,
    )
    .all() as unknown as Array<{ agent_id: string; delivered: number; unread: number }>;
  const threads = db
    .prepare(
      "SELECT id, owner_agent_id, title, state, created_at FROM threads ORDER BY created_at ASC",
    )
    .all() as unknown as Array<{
    id: string;
    owner_agent_id: string;
    title: string;
    state: string;
    created_at: number;
  }>;
  const runs = db
    .prepare(
      `SELECT id, thread_id, workflow_id, state, created_at FROM workflow_runs
       ORDER BY created_at DESC LIMIT 20`,
    )
    .all() as unknown as Array<{
    id: string;
    thread_id: string;
    workflow_id: string;
    state: string;
    created_at: number;
  }>;
  // one IN query instead of N+1 per tick (评审 #2)
  const stepsByRun: Array<{ run_id: string; steps: Array<{ run_id: string; step_id: string; state: string; err: string }> }> = [];
  if (runs.length > 0) {
    const placeholders = runs.map(() => "?").join(",");
    const allSteps = db
      .prepare(
        `SELECT run_id, step_id, state, substr(coalesce(error,''),1,80) err FROM step_runs
         WHERE run_id IN (${placeholders}) ORDER BY seq ASC`,
      )
      .all(...runs.map((r) => r.id)) as unknown as Array<{ run_id: string; step_id: string; state: string; err: string }>;
    for (const r of runs) {
      stepsByRun.push({ run_id: r.id, steps: allSteps.filter((s) => s.run_id === r.id) });
    }
  }
  // newest-first for the console ("最近 20 条") — DESC window keeps the
  // latest rows, not the oldest twenty reversed (评审 #1 proper fix)
  const auditRows = queryAudit(db, { limit: 20, order: "desc" });
  // cap per-thread posts: view shows latest M per thread, plus the true total
  // so the console never misstates a thread's size (评审 #3)
  const POSTS_PER_THREAD = 50;
  const postsByThread = threads.map((t) => {
    const all = selectPosts(db, t.id, -1);
    return {
      thread_id: t.id,
      total_posts: all.length,
      posts: all.slice(-POSTS_PER_THREAD).map(publicPost),
    };
  });
  sendJson(res, 200, {
    ...snap,
    view: {
      inbox,
      names: Object.fromEntries(nameOf),
      threads,
      posts_by_thread: postsByThread,
      runs,
      steps_by_run: stepsByRun,
      audit: auditRows.map((e) => ({
        seq: e.seq,
        ts: e.timestamp,
        actor: e.actor,
        action: e.action,
        target_type: e.target_type,
        target_id: e.target_id,
        result: e.result,
        // payload visible in-console again (评审 #4 — 观测载体不降级), truncated
        payload: e.payload_snapshot.slice(0, 200),
      })),
    },
  });
}

/** Token travels via query param by design (local demo tool); the shell reads it
 *  from its own location.search client-side so the server never echoes it back. */
const DASHBOARD_SHELL = `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<title>Agent BBS — dashboard</title><style>
 body{font-family:-apple-system,'PingFang SC',sans-serif;margin:20px;color:#1a1a1a;background:#f6f7f9}
 h1{font-size:18px} .muted{color:#888;font-size:12px}
 .cards{display:flex;gap:14px;flex-wrap:wrap;margin-top:14px}
 .card{background:#fff;border:1px solid #d9dde3;border-radius:10px;padding:12px 14px;min-width:230px;box-shadow:0 1px 3px rgba(0,0,0,.06)}
 .badge{display:inline-block;padding:2px 10px;border-radius:999px;font-size:12px;color:#fff}
 .st-serve{background:#0a7d32}.st-working{background:#b45309}.st-idle{background:#5b8def}.st-error{background:#b3261e}.st-offline{background:#9aa0a6}
 .rs-ok{background:#0a7d32}.rs-running{background:#5b8def}.rs-pending{background:#9aa0a6}.rs-failed{background:#b3261e}.rs-cancelled{background:#b3261e}.rs-skipped{background:#b45309}
 ol{margin:8px 0 4px;padding-left:18px;font-size:13px;line-height:1.55}
 .pollline{color:#888;font-size:12px;border-top:1px dashed #e3e6ea;padding-top:6px;margin-top:6px}
 #err{color:#b3261e;font-size:13px}
 table{border-collapse:collapse;margin:8px 0;font-size:13px;background:#fff;border-radius:8px}
 td,th{border:1px solid #e3e6ea;padding:4px 8px;text-align:left}
 th{background:#eef1f4}
 pre{white-space:pre-wrap;margin:4px 0;font-size:12px;background:#f6f7f9;border-radius:6px;padding:6px}
 details>summary{cursor:pointer}
 .section{margin-top:22px}
 .state-open{color:#0a7d32}.state-locked{color:#b45309}.state-closed{color:#b3261e}</style></head><body>
<h1>Agent BBS — 控制台</h1><div class="muted">每秒自动刷新 · 只读 · 状态卡=进程活动（内存），Threads/Runs/Audit=落库权威（DB 聚合，重启后仍正确）</div>
<div id="err"></div><div id="app" class="cards">loading…</div>
<div id="view" class="section">loading view…</div>
<script>
var STATUS={working:["工作中","st-working"],idle:["空闲","st-idle"],error:["异常退避","st-error"],offline:["失联","st-offline"]};
var RS={succeeded:"rs-ok",running:"rs-running",pending:"rs-pending",failed:"rs-failed",cancelled:"rs-cancelled",skipped:"rs-skipped",ok:"rs-ok",error:"rs-failed"};
function esc(s){return String(s).replace(/[&<>"']/g,function(c){return (c==="&")?"&amp;":(c==="<")?"&lt;":(c===">")?"&gt;":(c==='"')?"&quot;":"&#39;"})}
function ago(ts){return ts==null?"—":Math.max(0,Math.round((Date.now()-ts)/1000))+"s"}
function card(title,badgeCls,badgeText,sub,bodyHtml,pollHtml){
 return "<div class='card'><h3 style='margin:0'>"+title+" <span class='badge "+badgeCls+"'>"+esc(badgeText)+"</span></h3>"
  +(sub||"")+"<ol>"+bodyHtml+"</ol>"+(pollHtml||"")+"</div>"}
function fmtTs(ts){return ts==null?"—":new Date(ts).toLocaleTimeString()}
function build(data){
 var out="";
 var s=data.server;
 out+=card("SERVER","st-serve","serving",
   "<div class='muted'>uptime "+s.uptime_s+"s · 累计请求 "+s.req_count+" · 全局 seq="+s.last_seq+"</div>",
   s.recent_audit.length?s.recent_audit.map(function(e){return "<li>"+esc(e.action)+" <span class='muted'>by "+esc(e.actor)+" · "+esc(e.result)+"</span></li>"}).join(""):"<li class='muted'>暂无审计</li>","");
 data.agents.forEach(function(a){
  var m=STATUS[a.status]||STATUS.offline;
  var rows=(a.recent&&a.recent.length)?a.recent.slice(0,3).map(function(r){
    return "<li>"+esc(r.label||r.kind)+" <span class='muted'>·"+ago(r.ts)+"前</span></li>";
  }).join(""):"<li class='muted'>暂无动作上报</li>";
  var sub="";
  if(a.status==="working"&&a.recent&&a.recent[0])sub="<div class='muted'>（已进行 "+ago(a.recent[0].ts)+"）</div>";
  out+=card(esc(a.name)+" <code class='muted' style='font-size:11px'>"+esc(a.id)+"</code>",m[1],m[0],sub,rows,
   "<div class='pollline'>"+(a.last_poll_ts!=null?("巡检心跳："+ago(a.last_poll_ts)+"前"):"尚未巡检")+"</div>");
 });
 document.getElementById("app").innerHTML=out;
 buildView(data.view||{});
}
function buildView(v){
 var names=v.names||{};
 // preserve the user's <details> open/closed state across the 1s re-render
 // (评审：折叠后立刻展开 / 展开后立刻折叠 —— innerHTML rebuild resets it)
 var openSet={};
 document.querySelectorAll("#view details[id]").forEach(function(d){
   if(d.open)openSet[d.id]="1";
   else openSet[d.id]="0";
 });
 var html="";
 html+="<h2 style='font-size:15px'>Inbox 投递</h2><table><tr><th>agent</th><th>delivered</th><th>unread</th></tr>";
 (v.inbox||[]).forEach(function(i){
  html+="<tr><td>"+esc(names[i.agent_id]||i.agent_id)+" <code class='muted'>"+esc(i.agent_id)+"</code></td><td>"+i.delivered+"</td><td>"+i.unread+"</td></tr>"});
 html+="</table>";
 html+="<h2 style='font-size:15px'>Threads</h2>";
 (v.threads||[]).forEach(function(t){
  var pb=(v.posts_by_thread||[]).find(function(x){return x.thread_id===t.id});
  var posts=pb?pb.posts:[];
  var total=pb?pb.total_posts:posts.length;
  var countLabel=total>posts.length?("showing latest "+posts.length+" of "+total+" posts"):(posts.length+" posts");
  // id = open-state key; a remembered "0" (user collapsed it) wins over the default open
  var openAttr=openSet["th:"+t.id]==="0"?"":" open";
  html+="<details id='th:"+esc(t.id)+"'"+openAttr+"><summary><code>"+esc(t.id)+"</code> — 《"+esc(t.title)+"》<span class='state-"+esc(t.state)+"'> ["+esc(t.state)+"]</span> · "+countLabel+" · <span class='muted'>楼主 "+esc(names[t.owner_agent_id]||t.owner_agent_id)+" · "+fmtTs(t.created_at)+"</span></summary>";
  posts.forEach(function(p){
   var who=p.author_kind==="root"?"owner(root)":(p.author_kind==="role_instance"?("role:"+(p.author_role_id||"?")):(names[p.author_agent_id]||"?"));
   var pOpen=openSet["p:"+p.id]==="1"?" open":"";
   html+="<details id='p:"+esc(p.id)+"'"+pOpen+"><summary class='muted'>seq="+p.seq+" · "+esc(who)+(p.schema_warning?" · ⚠"+esc(p.schema_warning):"")+" · "+fmtTs(p.created_at)+"</summary><pre>"+esc(p.body)+"</pre></details>"});
  html+="</details>"});
 html+="<h2 style='font-size:15px'>Workflow Runs（最近 20）</h2><table><tr><th>run</th><th>workflow</th><th>thread</th><th>state</th><th>steps</th></tr>";
 (v.runs||[]).forEach(function(r,i){
  var st=v.steps_by_run[i]?v.steps_by_run[i].steps:[];
  html+="<tr><td><code>"+esc(r.id)+"</code></td><td>"+esc(r.workflow_id)+"</td><td><code>"+esc(r.thread_id)+"</code></td>"
   +"<td><span class='badge "+(RS[r.state]||"rs-pending")+"'>"+esc(r.state)+"</span></td><td>"
   +st.map(function(x){return "<span class='badge "+(RS[x.state]||"rs-pending")+"'>"+esc(x.step_id)+"</span>"+(x.err?" <span class='muted'>"+esc(x.err)+"</span>":"")}).join(" ")+"</td></tr>"});
 html+="</table>";
 html+="<h2 style='font-size:15px'>Audit（最近 20 条，全量见 audit query CLI）</h2><table><tr><th>seq</th><th>time</th><th>actor</th><th>action</th><th>target</th><th>result</th><th>payload</th></tr>";
 (v.audit||[]).forEach(function(e){
  html+="<tr><td>"+e.seq+"</td><td>"+fmtTs(e.ts)+"</td><td>"+esc(e.actor)+"</td><td>"+esc(e.action)+"</td><td>"+esc(e.target_type)+":"+esc(e.target_id)+"</td><td>"+(e.result==="ok"?"ok":"<strong style='color:#b3261e'>"+esc(e.result)+"</strong>")+"</td><td><details><summary class='muted'>snapshot</summary><pre>"+esc(e.payload||"")+"</pre></details></td></tr>"});
 html+="</table>";
 document.getElementById("view").innerHTML=html;
}
async function tick(){
 try{
  var t=new URLSearchParams(location.search).get("token")||"";
  // Bearer header instead of query param: the 1s poll would otherwise write
  // the token into the access log 60x/min (评审 #5)
  var r=await fetch("./dashboard/data",{headers:{authorization:"Bearer "+t}});
  if(r.status===401){document.getElementById("err").textContent="401：请在地址栏附上 ?token=<ROOT_TOKEN>";return}
  document.getElementById("err").textContent="";
  build(await r.json());
 }catch(e){document.getElementById("err").textContent="刷新失败："+String(e)}}
tick();setInterval(tick,1000);
</script></body></html>`;

async function hDashboardPage(ctx: RouteCtx): Promise<void> {
  const { db, req, res, url } = ctx;
  const token = url.searchParams.get("token") ?? bearerToken(req);
  if (!token || !verifyRootToken(db, token)) {
    html401(res, "dashboard 仅 owner 可见。");
    return;
  }
  sendHtml(res, 200, DASHBOARD_SHELL);
}
