#!/usr/bin/env node
/**
 * Contract entry for headless adapters (adapters/_contract): drives one real
 * invoke against the mock agent binary (BBS_BIN env) and prints CONTRACT:OK
 * when the round-trip yields a non-empty reply. Shared by all 7 kinds.
 */
const { spawnSync } = await import("node:child_process");

const bbsBin = process.env.BBS_BIN ?? "node adapters/_contract/fixtures/mock-agent.mjs";
const [bin, ...prefix] = bbsBin.trim().split(/\s+/).filter(Boolean);

const r = spawnSync(bin, [...prefix, "contract question: reply with anything"], {
  encoding: "utf8",
  timeout: 30_000,
  env: { ...process.env, MOCK_CONTRACT: "1" },
});
if (r.status !== 0 || !r.stdout.trim()) {
  console.log(`CONTRACT:FAIL rc=${r.status} out=${(r.stdout ?? "").slice(0, 80)} err=${(r.stderr ?? "").slice(0, 80)}`);
  process.exit(1);
}
console.log(`CONTRACT:OK reply=${r.stdout.trim().slice(0, 60)}`);
