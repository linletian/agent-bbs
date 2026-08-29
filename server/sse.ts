import type { IncomingMessage, ServerResponse } from "node:http";
import type { Database } from "./db.ts";
import { authenticateAgent, verifyRootToken, hasScope } from "./auth.ts";
import { ApiError, bearerToken } from "./http.ts";
import type { PostRow } from "./routes.ts";

// SSE long subscription (architecture.md §L, requirements.md §4.2).
// Server-side 1s polling reusing the since-cursor query — zero new deps, and
// the since cursor stays the only catch-up path (Q6): a client that
// disconnects resumes with ?since=<last_seq> exactly like a short-poller.

const POLL_MS = 1_000; // heartbeat rides the poll tick — one interval total
/**
 * Per-(thread, identity) cap: ≤5 agents × a handful of threads per plan M4
 * ("连接上限 ≤5 agent × thread"). One agent cannot starve others' stream slots
 * (A1); a global bound below still guards runaway totals.
 */
const PER_KEY_LIMIT = 5;
const MAX_CONNECTIONS = 32;

const openConnections = new Set<ServerResponse>();
const perKeyConnections = new Map<string, number>();

interface StreamClient {
  res: ServerResponse;
  threadId: string;
  identityKey: string;
  lastSeq: number;
  heartbeat: NodeJS.Timeout;
}

const clients = new Set<StreamClient>();

export function sseConnectionCount(): number {
  return clients.size;
}

function writeEvent(client: StreamClient, post: PostRow): void {
  const payload = JSON.stringify({
    seq: post.seq,
    id: post.id,
    thread_id: client.threadId,
    author_kind: post.author_kind,
    author_agent_id: post.author_agent_id,
    author_role_id: post.author_role_id,
    body: post.body,
    schema_warning: post.schema_warning,
    pinned: post.pinned === 1,
    created_at: post.created_at,
  });
  client.res.write(`id: ${post.seq}\nevent: post\ndata: ${payload}\n\n`);
  client.lastSeq = post.seq;
}

/** Close a client gracefully; idempotent. Sends a terminal event first (R4)
 * so proxies/clients see explicit closure semantics, not just a TCP FIN. */
function closeClient(client: StreamClient, withBye = false): void {
  clearInterval(client.heartbeat);
  clients.delete(client);
  openConnections.delete(client.res);
  const left = (perKeyConnections.get(client.identityKey) ?? 1) - 1;
  if (left <= 0) perKeyConnections.delete(client.identityKey);
  else perKeyConnections.set(client.identityKey, left);
  if (!client.res.writableEnded) {
    if (withBye) {
      try {
        client.res.write(`event: bye\ndata: shutting down\n\n`);
      } catch {
        /* socket already gone */
      }
    }
    client.res.end();
  }
}

/**
 * GET /threads/{id}/stream — text/event-stream. Auth: root or agent PAT with
 * thread:read. Emits every post with seq > ?since= in order, a comment-line
 * heartbeat every 1s riding the poll tick (defeats half-open connections), and
 * closes on client disconnect (EPIPE-safe).
 */
export function handleThreadStream(
  db: Database,
  req: IncomingMessage,
  res: ServerResponse,
  threadId: string,
  sinceParam: string | null,
): void {
  // auth inline: SSE bypasses the normal JSON error path
  const token = bearerToken(req);
  if (!token) {
    res.writeHead(401, { "content-type": "text/plain" });
    res.end("missing Authorization: Bearer token");
    return;
  }
  let identityKey = "root";
  const isRoot = verifyRootToken(db, token);
  if (!isRoot) {
    const agent = authenticateAgent(db, token);
    if (!agent || !agent.enabled || !hasScope(agent, "thread:read")) {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end("invalid token or insufficient scope");
      return;
    }
    identityKey = agent.id;
  }

  const thread = db.prepare("SELECT id, state FROM threads WHERE id = ?").get(threadId) as
    | { id: string }
    | undefined;
  if (!thread) {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end(`thread '${threadId}' does not exist`);
    return;
  }
  // per (identity, thread) cap keeps one agent from starving others (A1);
  // the global cap guards runaway totals (defensive, plan M4)
  const perKey = `stream:${identityKey}:${threadId}`;
  if ((perKeyConnections.get(perKey) ?? 0) >= PER_KEY_LIMIT) {
    res.writeHead(503, { "content-type": "text/plain", "retry-after": "5" });
    res.end(`too many streams for this identity+thread (limit ${PER_KEY_LIMIT})`);
    return;
  }
  if (openConnections.size >= MAX_CONNECTIONS) {
    res.writeHead(503, { "content-type": "text/plain", "retry-after": "5" });
    res.end("too many open streams");
    return;
  }

  const since = Number(sinceParam ?? "0");
  const lastSeq = Number.isInteger(since) && since >= 0 ? since : 0;

  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  res.write(`retry: 3000\n\n`);

  const client: StreamClient = { res, threadId, identityKey: perKey, lastSeq, heartbeat: null as never };
  openConnections.add(res);
  perKeyConnections.set(perKey, (perKeyConnections.get(perKey) ?? 0) + 1);
  clients.add(client);

  // initial backlog + poll loop; a closed thread still streams history (read side)
  const poll = (): void => {
    try {
      const rows = db
        .prepare(
          `SELECT seq, id, author_kind, author_agent_id, author_role_id, body, schema_warning, pinned, created_at
           FROM posts WHERE thread_id = ? AND seq > ? ORDER BY seq ASC`,
        )
        .all(threadId, client.lastSeq) as unknown as PostRow[];
      for (const row of rows) writeEvent(client, row);
    } catch {
      /* db hiccup — next tick retries */
    }
  };
  poll();

  client.heartbeat = setInterval(() => {
    try {
      poll();
      res.write(`: heartbeat ${Date.now()}\n\n`);
    } catch {
      closeClient(client);
    }
  }, POLL_MS);

  req.on("close", () => closeClient(client));
  res.on("error", () => closeClient(client)); // EPIPE and friends
  res.on("close", () => closeClient(client));
}

export function closeAllStreams(): void {
  for (const client of [...clients]) closeClient(client, true);
}
