import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface ClientConfig {
  serverUrl: string;
  token: string;
}

function credentialsFilePath(): string {
  return path.join(os.homedir(), ".config", "bbs", "credentials");
}

function readCredentialsFile(): Record<string, string> {
  const file = credentialsFilePath();
  if (!fs.existsSync(file)) return {};
  const out: Record<string, string> = {};
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = /^\s*([a-z_]+)\s*=\s*(.+?)\s*$/.exec(line);
    if (m && m[1] && m[2]) out[m[1]] = m[2];
  }
  return out;
}

export function resolveAgentConfig(): ClientConfig {
  const creds = readCredentialsFile();
  const token = process.env.BBS_AGENT_TOKEN ?? creds["agent_token"];
  if (!token) {
    fail(
      "no agent PAT found — set BBS_AGENT_TOKEN or add 'agent_token=...' to " +
        credentialsFilePath(),
    );
  }
  return { serverUrl: resolveServerUrl(), token };
}

export function resolveRootConfig(): ClientConfig {
  const creds = readCredentialsFile();
  const token = process.env.BBS_ROOT_TOKEN ?? creds["root_token"];
  if (!token) {
    fail(
      "no root token found — set BBS_ROOT_TOKEN or add 'root_token=...' to " +
        credentialsFilePath(),
    );
  }
  return { serverUrl: resolveServerUrl(), token };
}

export function resolveServerUrl(): string {
  if (process.env.BBS_SERVER_URL) {
    return process.env.BBS_SERVER_URL.replace(/\/+$/, "");
  }
  const port = process.env.BBS_PORT ?? "7788";
  const host = process.env.BBS_HOST ?? "127.0.0.1";
  return `http://${host}:${port}`;
}

export interface ClientResponse {
  status: number;
  body: unknown;
  contentType?: string;
}

/** Print an error line to stderr and exit non-zero — the CLI error convention. */
export function fail(message: string): never {
  console.error(`bbs: ${message}`);
  process.exit(1);
}

export function isOk(r: ClientResponse): boolean {
  return r.status >= 200 && r.status < 300;
}

export function expectOkOrExit(r: ClientResponse, context: string): void {
  if (!isOk(r)) {
    const b = r.body as { error?: string; message?: string } | null;
    fail(`${context} failed (HTTP ${r.status}): ${b?.error ?? "unknown"} — ${b?.message ?? ""}`);
  }
}

// exponential backoff per plan §5 M2 / architecture.md §E:
// network errors + 429/5xx retry 3× at 200→400→800ms (±20% jitter); 4xx never retried.
const RETRY_DELAYS_MS = [200, 400, 800];

function jittered(ms: number): number {
  const jitter = ms * 0.2;
  return Math.round(ms + (Math.random() * 2 - 1) * jitter);
}

function retryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

async function fetchWithBackoff(url: URL, init: RequestInit): Promise<Response> {
  let lastError = "";
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, jittered(RETRY_DELAYS_MS[attempt - 1] ?? 200)));
    }
    try {
      const res = await fetch(url, init);
      if (retryableStatus(res.status) && attempt < RETRY_DELAYS_MS.length) {
        lastError = `HTTP ${res.status}`;
        continue;
      }
      return res;
    } catch (e) {
      lastError = String(e);
    }
  }
  fail(
    `cannot reach BBS server at ${url.origin} after ${RETRY_DELAYS_MS.length + 1} attempts: ${lastError}`,
  );
}

export async function apiRequest(
  cfg: ClientConfig,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  pathname: string,
  opts: { query?: Record<string, string | undefined>; body?: unknown } = {},
): Promise<ClientResponse> {
  const url = new URL(pathname, cfg.serverUrl);
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    if (v !== undefined) url.searchParams.set(k, v);
  }
  const headers: Record<string, string> = {
    authorization: `Bearer ${cfg.token}`,
  };
  const init: RequestInit = { method, headers };
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(opts.body);
  }

  const res = await fetchWithBackoff(url, init);

  let body: unknown = null;
  const text = await res.text();
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text; // non-JSON (e.g. thread export) passes through verbatim
    }
  }
  return { status: res.status, body, contentType: res.headers.get("content-type") ?? "" };
}
