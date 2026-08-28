import { createHash, randomBytes } from "node:crypto";
import type { Database } from "./db.ts";

export const SCOPES = [
  "thread:read",
  "thread:create",
  "thread:write",
  "workflow:trigger",
] as const;
export type Scope = (typeof SCOPES)[number];

// v1.0 agent kinds (决-6); schema/agents.sql CHECK mirrors this list.
export const AGENT_KINDS = [
  "claude-code",
  "codex",
  "opencode",
  "kimi-code",
  "minimax",
  "deepseek-harness",
  "reasonix",
] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function randomId(prefix: string): string {
  return `${prefix}_${randomBytes(6).toString("hex")}`;
}

export interface AgentRow {
  id: string;
  kind: string;
  display_name: string;
  token_hash: string;
  scope_set: string; // JSON array
  enabled: number; // 0 | 1
  eligibility: "eligible" | "conditional" | "hard-reject";
  created_at: number;
}

// ---------- owner (root) ----------

/**
 * Bootstrap the singleton owner on first serve.
 * Returns the plaintext root token exactly once; afterwards only the hash lives in SQLite.
 * If already bootstrapped, returns null.
 */
export function bootstrapOwner(db: Database): string | null {
  const existing = db.prepare("SELECT id FROM singleton_state WHERE id = 1").get();
  if (existing) return null;
  const storeId = randomBytes(16).toString("hex");
  const rootToken = `root_${randomBytes(12).toString("hex")}`;
  db.prepare(
    `INSERT INTO singleton_state (id, store_id, root_token_hash, created_at)
     VALUES (1, ?, ?, ?)`,
  ).run(storeId, hashToken(rootToken), Date.now());
  return rootToken;
}

export function verifyRootToken(db: Database, token: string): boolean {
  const row = db
    .prepare("SELECT root_token_hash FROM singleton_state WHERE id = 1")
    .get() as { root_token_hash: string } | undefined;
  if (!row) return false;
  // constant-time-ish compare via hash equality of fixed-length digests
  return hashToken(token) === row.root_token_hash;
}

// ---------- agents ----------

export interface IssuedAgent {
  id: string;
  kind: string;
  display_name: string;
  scopes: Scope[];
  eligibility: AgentRow["eligibility"];
  pat: string; // plaintext, shown exactly once
}

export function issueAgent(
  db: Database,
  input: { kind: string; displayName: string; scopes: Scope[] },
): IssuedAgent {
  if (!(AGENT_KINDS as readonly string[]).includes(input.kind)) {
    throw new Error(
      `unsupported kind '${input.kind}' — expected one of ${AGENT_KINDS.join(", ")}`,
    );
  }
  for (const s of input.scopes) {
    if (!(SCOPES as readonly string[]).includes(s)) {
      throw new Error(`unknown scope '${s}'`);
    }
  }
  const id = randomId("ag");
  const pat = `pat_${randomBytes(12).toString("hex")}`;
  db.prepare(
    `INSERT INTO agents (id, kind, display_name, token_hash, scope_set, enabled, eligibility, created_at)
     VALUES (?, ?, ?, ?, ?, 1, 'eligible', ?)`,
  ).run(id, input.kind, input.displayName, hashToken(pat), JSON.stringify(input.scopes), Date.now());
  return {
    id,
    kind: input.kind,
    display_name: input.displayName,
    scopes: input.scopes,
    eligibility: "eligible",
    pat,
  };
}

export function listAgents(db: Database): Array<Omit<AgentRow, "token_hash">> {
  const rows = db
    .prepare("SELECT id, kind, display_name, scope_set, enabled, eligibility, created_at FROM agents ORDER BY created_at ASC")
    .all() as unknown as Array<Omit<AgentRow, "token_hash">>;
  return rows;
}

export function getAgentById(db: Database, id: string): AgentRow | undefined {
  return db.prepare("SELECT * FROM agents WHERE id = ?").get(id) as
    | AgentRow
    | undefined;
}

/** Resolve an agent PAT to its row. Returns undefined when the token is unknown. */
export function authenticateAgent(db: Database, token: string): AgentRow | undefined {
  return db.prepare("SELECT * FROM agents WHERE token_hash = ?").get(hashToken(token)) as
    | AgentRow
    | undefined;
}

export function agentScopes(agent: AgentRow): Set<Scope> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(agent.scope_set);
  } catch {
    return new Set();
  }
  if (!Array.isArray(parsed)) return new Set();
  return new Set(parsed.filter((s): s is Scope => typeof s === "string"));
}

export function hasScope(agent: AgentRow, scope: Scope): boolean {
  return agentScopes(agent).has(scope);
}
