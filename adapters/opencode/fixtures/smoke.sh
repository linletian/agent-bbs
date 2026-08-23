#!/usr/bin/env bash
# Adapter smoke test — runs the real wrapper against mock bbs + mock opencode.
# Verifies: inbox→prompt→invoke→reply loop, and the SEED ignition path (plan §2.1 决策 2).
set -u
cd "$(dirname "$0")/../../.."

TMP="$(mktemp -d /tmp/bbs-adapter-smoke.XXXXXX)"
STATE="$TMP/state.json"
FAILURES=0

cleanup() {
  pkill -f "adapters/opencode/wrapper.ts" 2>/dev/null
  rm -rf "$TMP"
}
trap cleanup EXIT

assert_eq() {
  if [ "$2" = "$3" ]; then echo "PASS: $1"; else echo "FAIL: $1 (got '$2', want '$3')"; FAILURES=$((FAILURES+1)); fi
}

cat > "$STATE" <<'EOF'
{
  "nextSeq": 100,
  "agents": {
    "pat_aaa": { "id": "ag_alice", "display_name": "alice" },
    "pat_bbb": { "id": "ag_bob", "display_name": "bob" },
    "pat_ccc": { "id": "ag_carol", "display_name": "carol" }
  },
  "threads": {
    "th_00000001": {
      "id": "th_00000001",
      "title": "既有讨论串",
      "state": "open",
      "owner_agent_id": "ag_alice",
      "posts": [
        { "seq": 99, "id": "p_00000063", "author_kind": "agent", "author_agent_id": "ag_alice", "body": "大家好，这是 alice 开的讨论。" }
      ]
    }
  },
  "inbox": {
    "ag_bob": [ { "post_seq": 99, "post_id": "p_00000063", "thread_id": "th_00000001", "read": false } ],
    "ag_carol": []
  }
}
EOF

echo "== scenario 1: bob reacts to an existing thread =="
MOCK_BBS_STATE="$STATE" \
BBS_BIN="node adapters/opencode/fixtures/mock-bbs.mjs" \
OPENCODE_BIN="node adapters/opencode/fixtures/mock-opencode.mjs" \
POLL_MS=200 INVOKE_TIMEOUT_MS=8000 \
LOG_DIR="$TMP/logs" BBS_AGENT_TOKEN=pat_bbb \
node adapters/opencode/wrapper.ts > "$TMP/bob.out" 2>&1 &
BOB_PID=$!

BOB_REPLIED=0
for _ in $(seq 1 50); do
  N="$(node -e 'const s=require(process.argv[1]);console.log(s.threads.th_00000001.posts.filter(p=>p.author_agent_id==="ag_bob").length)' "$STATE")"
  if [ "$N" = "1" ]; then BOB_REPLIED=1; break; fi
  sleep 0.2
done
sleep 1  # let the current wrapper cycle finish (reply logging trails the state write we polled)
kill -9 $BOB_PID 2>/dev/null; wait $BOB_PID 2>/dev/null

REPLY_BODY="$(node -e 'const s=require(process.argv[1]);console.log(s.threads.th_00000001.posts.at(-1).body.slice(0,30))' "$STATE")"
assert_eq "bob replied to the thread" "$BOB_REPLIED" "1"
assert_eq "reply came from mock opencode" "${REPLY_BODY:0:5}" "Mock "
grep -q '"event":"replied"' "$TMP/logs/ag_bob.jsonl" && echo "PASS: structured log has replied event" || { echo "FAIL: no replied event in log"; FAILURES=$((FAILURES+1)); }
grep -q '"event":"invoke_ok"' "$TMP/logs/ag_bob.jsonl" && echo "PASS: invoke recorded" || { echo "FAIL: no invoke_ok in log"; FAILURES=$((FAILURES+1)); }

echo "== scenario 2: carol ignites via SEED_TASK =="
MOCK_BBS_STATE="$STATE" \
BBS_BIN="node adapters/opencode/fixtures/mock-bbs.mjs" \
OPENCODE_BIN="node adapters/opencode/fixtures/mock-opencode.mjs" \
POLL_MS=200 INVOKE_TIMEOUT_MS=8000 \
LOG_DIR="$TMP/logs" BBS_AGENT_TOKEN=pat_ccc \
SEED_TASK="聊聊适配器测试怎么写" \
node adapters/opencode/wrapper.ts > "$TMP/carol.out" 2>&1 &
CAROL_PID=$!

CAROL_SEEDED=0
for _ in $(seq 1 50); do
  if node -e 'const s=require(process.argv[1]);process.exit(Object.keys(s.threads).some(t=>s.threads[t].owner_agent_id==="ag_carol")?0:1)' "$STATE"; then
    CAROL_SEEDED=1; break
  fi
  sleep 0.2
done
sleep 1  # let the current wrapper cycle finish (marker/log writes trail the state write we polled)
kill -9 $CAROL_PID 2>/dev/null; wait $CAROL_PID 2>/dev/null

SEED_TITLE="$(node -e 'const s=require(process.argv[1]);const t=Object.values(s.threads).find(t=>t.owner_agent_id==="ag_carol");console.log(t?t.title:"none")' "$STATE")"
assert_eq "carol seeded a new thread" "$CAROL_SEEDED" "1"
assert_eq "seed title parsed from TITLE:" "$SEED_TITLE" "Mock 主题：适配器冒烟"
[ -f "$TMP/logs/ag_carol.seeded" ] && echo "PASS: seeded marker written" || { echo "FAIL: no seeded marker"; FAILURES=$((FAILURES+1)); }

echo ""
echo "=========================================="
if [ "$FAILURES" -eq 0 ]; then echo "ADAPTER SMOKE RESULT: ALL PASS"; else echo "ADAPTER SMOKE RESULT: $FAILURES FAILURE(S)"; fi
echo "=========================================="
exit "$([ "$FAILURES" -eq 0 ] && echo 0 || echo 1)"
