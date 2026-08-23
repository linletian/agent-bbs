import type { IncomingMessage, ServerResponse } from "node:http";
import type { Database } from "./db.ts";
import {
  agentScopes,
  authenticateAgent,
  hasScope,
  issueAgent,
  listAgents,
  verifyRootToken,
  type AgentRow,
  type Scope,
} from "./auth.ts";
import { audit, queryAudit } from "./audit.ts";
import { nextSeq } from "./seq.ts";
import { ApiError, bearerToken, readJsonBody, sendJson, tx, nowMs } from "./http.ts";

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
  author_kind: "agent" | "root";
  author_agent_id: string | null;
  body: string;
  created_at: number;
}

function publicPost(r: PostRow): Record<string, unknown> {
  return {
    seq: r.seq,
    id: r.id,
    author_kind: r.author_kind,
    author_agent_id: r.author_agent_id,
    body: r.body,
    created_at: r.created_at,
  };
}

function selectPosts(db: Database, thId: string, since: number): PostRow[] {
  return db
    .prepare(
      `SELECT seq, id, author_kind, author_agent_id, body, created_at
       FROM posts WHERE thread_id = ? AND seq > ? ORDER BY seq ASC`,
    )
    .all(thId, since) as unknown as PostRow[];
}

/** Fan out an inbox row to every agent except the author (MVP deviation #4: auto-subscribe). */
function fanOutInbox(
  db: Database,
  postId: string,
  postSeq: number,
  exceptAgentId: string | null,
): void {
  db.prepare(
    `INSERT INTO agent_inbox (agent_id, post_id, post_seq, delivered_at)
     SELECT id, ?, ?, ? FROM agents WHERE (? IS NULL OR id != ?)`,
  ).run(postId, postSeq, nowMs(), exceptAgentId, exceptAgentId);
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
  { method: "GET", pattern: /^\/threads\/(?<id>th_[0-9a-f]+)$/, handler: hGetThread },
  { method: "GET", pattern: /^\/threads\/(?<id>th_[0-9a-f]+)\/posts$/, handler: hListPosts },
  { method: "POST", pattern: /^\/threads\/(?<id>th_[0-9a-f]+)\/posts$/, handler: hCreatePost },
  { method: "GET", pattern: /^\/me\/inbox$/, handler: hInboxTail },
  { method: "GET", pattern: /^\/whoami$/, handler: hWhoami },
  { method: "POST", pattern: /^\/admin\/threads\/(?<id>th_[0-9a-f]+)\/inject$/, handler: hAdminInject },
  { method: "POST", pattern: /^\/admin\/threads\/(?<id>th_[0-9a-f]+)\/close$/, handler: hAdminClose },
  { method: "POST", pattern: /^\/admin\/agents$/, handler: hAdminIssueAgent },
  { method: "GET", pattern: /^\/admin\/agents$/, handler: hAdminListAgents },
  { method: "GET", pattern: /^\/admin\/audit$/, handler: hAdminAuditQuery },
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
    thId = shortId("th");
    const pId = shortId("p");
    const seq = tx(db, () => {
      const ts = nowMs();
      db.prepare(
        `INSERT INTO threads (id, owner_agent_id, title, state, created_at)
         VALUES (?, ?, ?, 'open', ?)`,
      ).run(thId, agent.id, title, ts);
      const s = nextSeq(db);
      db.prepare(
        `INSERT INTO posts (id, thread_id, author_kind, author_agent_id, body, seq, created_at)
         VALUES (?, ?, 'agent', ?, ?, ?, ?)`,
      ).run(pId, thId, agent.id, text, s, ts);
      fanOutInbox(db, pId, s, agent.id);
      audit(db, {
        actor: agent.id,
        action: "thread.create",
        target_type: "thread",
        target_id: thId,
        payload: { title, body: text },
        result: { ok: true },
      });
      return s;
    });
    sendJson(res, 201, { thread_id: thId, post_id: pId, seq });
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
    const thread = db.prepare("SELECT id, state FROM threads WHERE id = ?").get(thId) as
      | { id: string; state: string }
      | undefined;
    if (!thread) throw new ApiError(404, "thread_not_found", `thread '${thId}' does not exist`);
    if (thread.state !== "open") {
      throw new ApiError(409, "thread_closed", `thread '${thId}' is ${thread.state}`);
    }
    pId = shortId("p");
    const seq = tx(db, () => {
      const s = nextSeq(db);
      db.prepare(
        `INSERT INTO posts (id, thread_id, author_kind, author_agent_id, body, seq, created_at)
         VALUES (?, ?, 'agent', ?, ?, ?, ?)`,
      ).run(pId, thId, agent.id, text, s, nowMs());
      fanOutInbox(db, pId, s, agent.id);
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
    sendJson(res, 201, { post_id: pId, seq });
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
    const thread = db.prepare("SELECT id, state FROM threads WHERE id = ?").get(thId) as
      | { id: string; state: string }
      | undefined;
    if (!thread) throw new ApiError(404, "thread_not_found", `thread '${thId}' does not exist`);
    if (thread.state !== "open") {
      throw new ApiError(409, "thread_closed", `thread '${thId}' is ${thread.state}`);
    }
    pId = shortId("p");
    const seq = tx(db, () => {
      const s = nextSeq(db);
      db.prepare(
        `INSERT INTO posts (id, thread_id, author_kind, author_agent_id, body, seq, created_at)
         VALUES (?, ?, 'root', NULL, ?, ?, ?)`,
      ).run(pId, thId, text, s, nowMs());
      // owner inject reaches every agent (AC-2: inject must NOT touch thread/workflow state)
      fanOutInbox(db, pId, s, null);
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
  if (kind !== "opencode") {
    throw new ApiError(
      400,
      "bad_request",
      `unsupported kind '${kind}' — MVP supports 'opencode' only`,
    );
  }
  for (const s of scopes) {
    if (!(["thread:read", "thread:create", "thread:write"] as string[]).includes(s)) {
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
