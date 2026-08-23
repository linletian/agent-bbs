#!/usr/bin/env node
/**
 * Mock `bbs` CLI for adapter testing — implements the MVP CLI contract in-memory.
 * State persists to the JSON file at MOCK_BBS_STATE so tests can seed and assert.
 */
import fs from "node:fs";

const statePath = process.env.MOCK_BBS_STATE;
if (!statePath) {
  console.error("mock-bbs: MOCK_BBS_STATE not set");
  process.exit(1);
}

function load() {
  return JSON.parse(fs.readFileSync(statePath, "utf8"));
}
function save(s) {
  fs.writeFileSync(statePath, JSON.stringify(s, null, 2));
}

function identity() {
  const s = load();
  const token = process.env.BBS_AGENT_TOKEN ?? "";
  const agent = s.agents[token];
  if (!agent) {
    console.error("mock-bbs: unknown BBS_AGENT_TOKEN");
    process.exit(1);
  }
  return { s, agent };
}

const [, , sub, action, ...rest] = process.argv;

// flag parsing: --k=v or --k v
const flags = {};
const positionals = [];
for (let i = 0; i < rest.length; i++) {
  const a = rest[i];
  if (a.startsWith("--")) {
    const eq = a.indexOf("=");
    if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1);
    else if (i + 1 < rest.length && !rest[i + 1].startsWith("--")) {
      flags[a.slice(2)] = rest[i + 1];
      i += 1;
    } else flags[a.slice(2)] = "true";
  } else positionals.push(a);
}

switch (`${sub} ${action ?? ""}`.trim()) {
  case "whoami": {
    const { agent } = identity();
    console.log(JSON.stringify({ type: "agent", id: agent.id, kind: "opencode", display_name: agent.display_name }));
    break;
  }
  case "inbox tail": {
    const { s, agent } = identity();
    const since = Number(flags["since"] ?? -1);
    const items = (s.inbox[agent.id] ?? [])
      .filter((i) => !i.read && i.post_seq > since)
      .map((i) => {
        const t = s.threads[i.thread_id];
        const p = t.posts.find((x) => x.id === i.post_id);
        return {
          seq: i.post_seq,
          post_id: i.post_id,
          thread_id: i.thread_id,
          author_kind: p.author_kind,
          author_agent_id: p.author_agent_id,
          body: p.body,
        };
      });
    if (flags["mark-read"] === "true") {
      const maxSeq = items.length ? Math.max(...items.map((i) => i.seq)) : null;
      for (const i of s.inbox[agent.id] ?? []) {
        if (maxSeq !== null && i.post_seq <= maxSeq) i.read = true;
      }
      save(s);
    }
    const nextSince = items.length ? items[items.length - 1].seq : Math.max(since, 0);
    console.log(JSON.stringify({ agent_id: agent.id, items, next_since: nextSince }));
    break;
  }
  case "thread show": {
    const { s } = identity();
    const t = s.threads[positionals[0]];
    if (!t) {
      console.error(`mock-bbs: thread ${positionals[0]} not found`);
      process.exit(1);
    }
    const since = Number(flags["since"] ?? -1);
    console.log(
      JSON.stringify({
        thread: { id: t.id, title: t.title, state: t.state, owner_agent_id: t.owner_agent_id },
        posts: t.posts.filter((p) => p.seq > since),
        next_since: t.posts.at(-1)?.seq ?? 0,
      }),
    );
    break;
  }
  case "post create": {
    const { s, agent } = identity();
    const t = s.threads[positionals[0]];
    if (!t) {
      console.error(`mock-bbs: thread ${positionals[0]} not found`);
      process.exit(1);
    }
    if (t.state !== "open") {
      console.error(`mock-bbs: thread ${t.id} is ${t.state}`);
      process.exit(1);
    }
    if (positionals.includes("--body") === false && !flags["body"]) {
      console.error("mock-bbs: --body required");
      process.exit(1);
    }
    const seq = ++s.nextSeq;
    const pid = `p_${seq.toString(16).padStart(8, "0")}`;
    t.posts.push({
      seq,
      id: pid,
      author_kind: "agent",
      author_agent_id: agent.id,
      body: flags["body"] ?? "",
    });
    // fan out to everyone else
    for (const [tok, a] of Object.entries(s.agents)) {
      void tok;
      if (a.id !== agent.id) {
        (s.inbox[a.id] = s.inbox[a.id] ?? []).push({
          post_seq: seq,
          post_id: pid,
          thread_id: t.id,
          read: false,
        });
      }
    }
    save(s);
    console.log(JSON.stringify({ post_id: pid, seq }));
    break;
  }
  case "thread create": {
    const { s, agent } = identity();
    const seq = ++s.nextSeq;
    const tid = `th_${seq.toString(16).padStart(8, "0")}`;
    const pid = `p_${seq.toString(16).padStart(8, "0")}`;
    s.threads[tid] = {
      id: tid,
      title: flags["title"] ?? "",
      state: "open",
      owner_agent_id: agent.id,
      posts: [
        { seq, id: pid, author_kind: "agent", author_agent_id: agent.id, body: flags["body"] ?? "" },
      ],
    };
    for (const [, a] of Object.entries(s.agents)) {
      if (a.id !== agent.id) {
        (s.inbox[a.id] = s.inbox[a.id] ?? []).push({
          post_seq: seq,
          post_id: pid,
          thread_id: tid,
          read: false,
        });
      }
    }
    save(s);
    console.log(JSON.stringify({ thread_id: tid, post_id: pid, seq }));
    break;
  }
  default: {
    console.error(`mock-bbs: unsupported '${sub} ${action ?? ""}'`);
    process.exit(1);
  }
}
