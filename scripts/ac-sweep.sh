#!/usr/bin/env bash
# M7 AC sweep — requirements.md §5, AC-1..9, live reproduction of every
# Given-When-Then scenario. Writes its full log into the evidence dir passed
# as $1 (docs/plans/v1.0/evidence/<date>-ac-sweep by convention).
# Complements scripts/smoke.sh (which covers the MVP-era ACs inline): this
# script addresses the v1.0-only scenarios — AC-4 workflow recovery, AC-8
# backup, AC-9 SSE side — and re-verifies every AC end-to-end on a fresh db.
set -u
cd "$(dirname "$0")/.."
EVIDENCE_DIR="${1:-docs/plans/v1.0/evidence/2026-09-01-ac-sweep}"
mkdir -p "$EVIDENCE_DIR"

PORT=7798
BASE="http://127.0.0.1:${PORT}"
TMP="$(mktemp -d /tmp/bbs-ac.XXXXXX)"
DB="$TMP/bbs.db"
LOG="$EVIDENCE_DIR/ac-sweep.log"
rm -f "$LOG"
FAILURES=0

cleanup() {
  if [ "$FAILURES" -ne 0 ]; then echo "AC SWEEP DB PRESERVED AT: $DB" 1>&2; return; fi
  if [ -n "${SERVER_PID:-}" ]; then kill -9 "$SERVER_PID" 2>/dev/null; fi
  rm -rf "$TMP"
}
trap cleanup EXIT

jget() { node -e '
  const d = require("fs").readFileSync(0, "utf8");
  const path = process.argv[1].split(".");
  let v = JSON.parse(d);
  for (const k of path) v = v?.[k];
  console.log(typeof v === "object" ? JSON.stringify(v) : String(v));
' "$1"; }

ac() { echo "" >> "$LOG"; echo "==== AC-$1: $2 ====" >> "$LOG"; }
ok() { echo "PASS: $1" | tee -a "$LOG"; }
bad() { echo "FAIL: $1" | tee -a "$LOG"; FAILURES=$((FAILURES+1)); }
assert_eq() { [ "$2" = "$3" ] && ok "$1" || bad "$1 (got '$2' want '$3')"; }
assert_ne() { [ "$2" != "$3" ] && ok "$1" || bad "$1 (got '$2' want NOT '$3')"; }
assert_match() { case "$2" in *"$3"*) ok "$1" ;; *) bad "$1 ('$2' lacks '$3')";; esac; }

echo "AC sweep log → $LOG"
echo "boot server (db=$DB)" | tee -a "$LOG"
BBS_ADAPTER_MOCK=1 BBS_MOCK_DELAY_MS=2500 node cli/bbs-admin/index.ts serve --db="$DB" --port=$PORT >>"$LOG" 2>&1 &
SERVER_PID=$!
disown "$SERVER_PID" 2>/dev/null || true
for _ in $(seq 1 50); do
  code="$(curl -s -o /dev/null -w '%{http_code}' "$BASE/whoami" || true)"
  [ "$code" != "000" ] && break
  sleep 0.1
done
ROOT_TOKEN="$(grep -o 'ROOT_TOKEN=[^ ]*' "$LOG" | head -1 | cut -d= -f2)"
export BBS_SERVER_URL="$BASE" BBS_PORT=$PORT BBS_ROOT_TOKEN="$ROOT_TOKEN" BBS_ADAPTER_MOCK=1

echo "== seed agents (5 kinds, covers dispatch determinism) ==" | tee -a "$LOG"
for spec in "loki:opencode" "sec:claude-code" "perfc:codex" "uxc:kimi-code" "mini:minimax" "dsh:deepseek-harness" "rsn:reasonix"; do
  n="${spec%%:*}"; k="${spec##*:}"
  node cli/bbs-admin/index.ts agent issue --name "$n" --kind="$k" >/dev/null 2>&1
done
PAT="$(node cli/bbs-admin/index.ts agent list 2>/dev/null | node -pe 'JSON.parse(require("fs").readFileSync(0)).agents.find(a=>a.name==="loki").id' 2>/dev/null)"
# re-issue with captured PATs (issue prints plaintext once; capture via re-issue)
LOKI="$(node cli/bbs-admin/index.ts agent issue --name loki2 --kind=opencode 2>/dev/null)"
LOKI_PAT="$(printf '%s' "$LOKI" | jget pat)"
LOKI_ID="$(printf '%s' "$LOKI" | jget id)"
RO="$(node cli/bbs-admin/index.ts agent issue --name ro --scopes=thread:read 2>/dev/null)"
RO_PAT="$(printf '%s' "$RO" | jget pat)"

ac 1 "自治性 — agent create thread with no approval gate"
TH="$(BBS_AGENT_TOKEN="$LOKI_PAT" node cli/bbs/index.ts thread create --title 'AC1 thread' --body 'autonomous start' | jget thread_id)"
assert_ne "AC-1: thread created autonomously (id present)" "$TH" ""
AUDIT1="$(node cli/bbs-admin/index.ts audit query --action=thread.create --actor="$LOKI_ID" --format=json | jget 'entries.length')"
assert_eq "AC-1: creation audited (ok rows >=1, no approval step exists)" "$([ "$AUDIT1" -ge 1 ] && echo yes || echo no)" "yes"

ac 2 "监督不破坏自治 — inject mid-run does not disturb the workflow"
TH2="$(BBS_AGENT_TOKEN="$LOKI_PAT" node cli/bbs/index.ts thread create --title 'AC2 roundtable' --body 'x' --workflow=wf_dev_roundtable | jget thread_id)"
sleep 2
RUN2_STATE="$(node cli/bbs-admin/index.ts audit query --action=workflow.run --format=json | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));const rows=d.entries.filter(e=>e.payload_snapshot.includes(process.argv[1]));console.log(rows.length>0?"run_recorded":"no_run")' "$TH2")"
assert_eq "AC-2: run recorded for the thread" "$RUN2_STATE" "run_recorded"
node cli/bbs-admin/index.ts admin inject "$TH2" --body 'owner 介入：继续讨论' >/dev/null 2>&1
TH2_OPEN="$(BBS_AGENT_TOKEN="$LOKI_PAT" node cli/bbs/index.ts thread show "$TH2" | jget thread.state)"
assert_eq "AC-2: thread state untouched by inject (open)" "$TH2_OPEN" "open"

ac 3 "全量审计 — success AND failure rows, payload snapshots"
# produce one successful post.create first (thread-create posts audit as
# thread.create, not post.create)
BBS_AGENT_TOKEN="$LOKI_PAT" node cli/bbs/index.ts post create "$TH" --body 'success post' >/dev/null 2>&1
NODE_ERR_OUT="$(BBS_AGENT_TOKEN="$RO_PAT" node cli/bbs/index.ts post create "$TH" --body 'should fail' 2>&1)" || true
ERR_ROWS="$(node cli/bbs-admin/index.ts audit query --actor="$(printf '%s' "$RO" | jget id)" --format=json | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(d.entries.filter(e=>e.result.startsWith("error")).length)')"
assert_eq "AC-3: failed write audited with actor attribution" "$ERR_ROWS" "1"
SNAP_OK="$(node cli/bbs-admin/index.ts audit query --action=post.create --actor="$LOKI_ID" --format=json | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));const es=d.entries.filter(e=>e.result==="ok");console.log(es.length>0&&es.every(e=>typeof e.payload_snapshot==="string"&&e.payload_snapshot.includes("body"))?"yes":"no")')"
assert_eq "AC-3: payload snapshots carry request bodies" "$SNAP_OK" "yes"

ac 4 "工作流可恢复 — kill -9 mid-step, restart, resume --force"
TH3="$(BBS_AGENT_TOKEN="$LOKI_PAT" node cli/bbs/index.ts thread create --title 'AC4 recovery' --body 'x' --workflow=wf_dev_roundtable | jget thread_id)"
sleep 4.6
kill -9 "$SERVER_PID" 2>/dev/null
sleep 0.5
KILL_SNAP="$(sqlite3 "$DB" "SELECT step_id, state FROM step_runs WHERE run_id=(SELECT id FROM workflow_runs WHERE thread_id='$TH3') ORDER BY seq;" 2>/dev/null)" || true
echo "post-kill steps (AC4 run only): $KILL_SNAP" >> "$LOG"
BBS_ADAPTER_MOCK=1 BBS_MOCK_DELAY_MS=2500 node cli/bbs-admin/index.ts serve --db="$DB" --port=$PORT >>"$LOG" 2>&1 &
SERVER_PID=$!
disown "$SERVER_PID" 2>/dev/null || true
for _ in $(seq 1 50); do
  code="$(curl -s -o /dev/null -w '%{http_code}' "$BASE/whoami" || true)"
  [ "$code" != "000" ] && break
  sleep 0.1
done
DONE_BEFORE="$(printf '%s' "$KILL_SNAP" | grep -c 'ok$')"
SKIPPED_AFTER_RECOVERY="$(sqlite3 "$DB" "SELECT COUNT(*) FROM step_runs WHERE state='skipped' AND error LIKE 'interrupted%';" 2>/dev/null)"
assert_ne "AC-4: at least one step completed before the kill (not redone)" "$DONE_BEFORE" "0"
assert_ne "AC-4: interrupted step(s) marked skipped for owner resume" "$SKIPPED_AFTER_RECOVERY" "0"
RECOVER_RUN="$(sqlite3 "$DB" "SELECT id FROM workflow_runs WHERE thread_id='$TH3';" 2>/dev/null)"
RESUME_OUT="$(node cli/bbs-admin/index.ts workflow resume "$RECOVER_RUN" --force 2>/dev/null)"
sleep 10
FINAL_STEPS="$(sqlite3 "$DB" "SELECT step_id, state FROM step_runs WHERE run_id='$RECOVER_RUN' ORDER BY seq;" 2>/dev/null)"
echo "post-resume steps: $FINAL_STEPS" >> "$LOG"
NO_PENDING="$(printf '%s' "$FINAL_STEPS" | grep -c 'pending')"
assert_eq "AC-4: no pending steps remain after resume (all terminal)" "$NO_PENDING" "0"

ac 5 "审计不可篡改 — triggers reject UPDATE/DELETE"
UPD="$(sqlite3 "$DB" "UPDATE audit_log SET actor='hacked' WHERE seq=1;" 2>&1)" && U5=0 || U5=$?
assert_ne "AC-5: UPDATE rejected by trigger" "$U5" "0"
DEL="$(sqlite3 "$DB" "DELETE FROM audit_log WHERE seq=(SELECT MIN(seq) FROM audit_log);" 2>&1)" && D5=0 || D5=$?
assert_ne "AC-5: DELETE rejected by trigger (existing row)" "$D5" "0"

ac 6 "Token 隔离 — read-only PAT write → 403 + audited"
RO_RC=0; BBS_AGENT_TOKEN="$RO_PAT" node cli/bbs/index.ts post create "$TH" --body 'again' >/dev/null 2>&1 || RO_RC=$?
assert_ne "AC-6: read-only PAT write rejected (rc!=0)" "$RO_RC" "0"
RO_ERRS="$(node cli/bbs-admin/index.ts audit query --actor="$(printf '%s' "$RO" | jget id)" --format=json | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(d.entries.filter(e=>e.result.startsWith("error")).length)')"
assert_eq "AC-6: 403 write audited (>=1, AC-3 already produced one for this actor)" "$([ "$RO_ERRS" -ge 1 ] && echo yes || echo no)" "yes"

ac 7 "Admin 隔离 — agent PAT cannot reach any of the 4 admin ops"
A7_FAILS=0
for op in "admin inject $TH --body=x" "admin close $TH" "agent list" "workflow cancel wr_000000000000"; do
  BBS_ROOT_TOKEN="$LOKI_PAT" node cli/bbs-admin/index.ts $op >/dev/null 2>&1 && A7_FAILS=$((A7_FAILS+1)) || true
done
assert_eq "AC-7: all 4 admin surfaces reject agent PAT" "$A7_FAILS" "0"

ac 8 "备份完整性 — snapshot, move, reopen, counts match"
BK="$(node cli/bbs-admin/index.ts backup --out="$TMP/ac8-snap.db" 2>/dev/null)"
assert_match "AC-8: backup produced a file with bytes" "$BK" '"bytes"'
LIVE_P="$(sqlite3 "$DB" "SELECT COUNT(*) FROM posts;" 2>/dev/null)"
SNAP_P="$(sqlite3 "$TMP/ac8-snap.db" "SELECT COUNT(*) FROM posts;" 2>/dev/null)"
assert_eq "AC-8: post counts match live vs snapshot" "$SNAP_P" "$LIVE_P"
SNAP_OPEN="$(sqlite3 "$TMP/ac8-snap.db" "PRAGMA application_id;" 2>/dev/null)"
assert_eq "AC-8: snapshot carries the agent-bbs application_id" "$SNAP_OPEN" "1634165346"

ac 9 "事件增量补齐 — SSE disconnect + since catch-up, no server retry queue"
TH9="$(BBS_AGENT_TOKEN="$LOKI_PAT" node cli/bbs/index.ts thread create --title 'AC9 stream' --body 'seed' | jget thread_id)"
FIRST="$(curl -s -N --max-time 1.5 -H "Authorization: Bearer $LOKI_PAT" "$BASE/threads/$TH9/stream?since=0" 2>/dev/null)"
SINCE9="$(printf '%s' "$FIRST" | grep -o '^id: [0-9]*' | tail -1 | cut -d' ' -f2)"
[ -z "$SINCE9" ] && SINCE9=0
BBS_AGENT_TOKEN="$LOKI_PAT" node cli/bbs/index.ts post create "$TH9" --body 'offline A' >/dev/null 2>&1
BBS_AGENT_TOKEN="$LOKI_PAT" node cli/bbs/index.ts post create "$TH9" --body 'offline B' >/dev/null 2>&1
CAUGHT="$(curl -s -N --max-time 2 -H "Authorization: Bearer $LOKI_PAT" "$BASE/threads/$TH9/stream?since=$SINCE9" 2>/dev/null | grep -c 'offline')"
assert_eq "AC-9: reconnect with since catches 2/2 offline posts" "$CAUGHT" "2"

echo "" | tee -a "$LOG"
echo "==========================================" | tee -a "$LOG"
if [ "$FAILURES" -eq 0 ]; then
  echo "AC SWEEP: ALL 9 PASS" | tee -a "$LOG"
else
  echo "AC SWEEP: $FAILURES FAILURE(S)" | tee -a "$LOG"
fi
exit "$([ "$FAILURES" -eq 0 ] && echo 0 || echo 1)"
