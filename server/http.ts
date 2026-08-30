import type { IncomingMessage, ServerResponse } from "node:http";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** Set when the failing operation already wrote its own audit row —
   * auditedWrite skips the outer failure row to keep one terminal row per attempt. */
  readonly alreadyAudited?: boolean;

  constructor(status: number, code: string, message: string, alreadyAudited = false) {
    super(message);
    this.status = status;
    this.code = code;
    this.alreadyAudited = alreadyAudited;
  }
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

export function sendHtml(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

const BODY_LIMIT = 80 * 1024; // 64KB post body + JSON envelope slack (requirements.md §4.5)

export async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > BODY_LIMIT) {
      throw new ApiError(413, "payload_too_large", `body exceeds ${BODY_LIMIT} bytes`);
    }
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) throw new ApiError(400, "empty_body", "request body must be JSON");
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new ApiError(400, "invalid_json", "request body is not valid JSON");
  }
}

/** Extract and validate the Bearer token from the Authorization header. */
export function bearerToken(req: IncomingMessage): string | null {
  const h = req.headers.authorization;
  if (!h) return null;
  const m = /^Bearer\s+(.+)$/.exec(h);
  return m?.[1] ?? null;
}

/**
 * Run fn inside an IMMEDIATE transaction; rollback on any throw.
 * node:sqlite is synchronous — a single writer at a time by construction.
 */
export function tx<T>(db: import("./db.ts").Database, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE;");
  try {
    const out = fn();
    db.exec("COMMIT;");
    return out;
  } catch (e) {
    db.exec("ROLLBACK;");
    throw e;
  }
}

export function nowMs(): number {
  return Date.now();
}
