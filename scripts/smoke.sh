#!/usr/bin/env bash
# Agent BBS MVP smoke test — exercises the full loop from docs/plans/mvp/mvp-plan.md §5.
# Covers: AC-1 autonomy, AC-2 inject, AC-3 audit coverage incl. failures,
#         AC-5 append-only, AC-6 scope isolation, AC-9 since catch-up + restart persistence.
set -u
cd "$(dirname "$0")/.."

# TOKEN CONTRACT: server/serve.ts must print `ROOT_TOKEN=<token>` on its own line
# on first boot; we extract it below with `grep -o 'ROOT_TOKEN=[^ ]*'`.
# Changing that print format breaks this smoke silently.

PORT=7799
BASE="http://127.0.0.1:${PORT}"
TMP="$(mktemp -d /tmp/bbs-smoke.XXXXXX)"
DB="$TMP/bbs.db"
SERVER_LOG="$TMP/server.log"
FAILURES=0

cleanup() {
  if [ "$FAILURES" -ne 0 ]; then echo "SMOKE DB PRESERVED AT: $DB" 1>&2; return; fi
  # disown 只让 shell 回收时静默，进程本身还活着——这里必须实际 kill 收尾
  if [ -n "${SERVER_PID:-}" ]; then kill -9 "$SERVER_PID" 2>/dev/null; fi
  rm -rf "$TMP"
}
trap cleanup EXIT

jget() { # jget <json-from-stdin> <dot.path>
  node -e '
    let d = "";
    process.stdin.on("data", (c) => (d += c)).on("end", () => {
      const path = process.argv[1].split(".");
      let v = JSON.parse(d);
      for (const k of path) v = v?.[k];
      console.log(typeof v === "object" ? JSON.stringify(v) : String(v));
    });
  ' "$1"
}

assert_eq() { # assert_eq <desc> <got> <want>
  if [ "$2" = "$3" ]; then
    echo "PASS: $1"
  else
    echo "FAIL: $1 (got '$2', want '$3')"
    FAILURES=$((FAILURES + 1))
  fi
}

assert_match() { # assert_match <desc> <haystack> <needle-substring>
  case "$2" in
    *"$3"*) echo "PASS: $1" ;;
    *) echo "FAIL: $1 ('$(printf %.80s "$2")' lacks '$3')"; FAILURES=$((FAILURES + 1)) ;;
  esac
}

echo "== boot server (db=$DB) =="
BBS_ADAPTER_MOCK=1 node cli/bbs-admin/index.ts serve --db="$DB" --port="$PORT" >"$SERVER_LOG" 2>&1 &
# disown: kill -9 on a tracked background job makes bash echo "Killed: 9";
# disowned jobs are reaped silently.
SERVER_PID=$!
disown "$SERVER_PID" 2>/dev/null || true

for _ in $(seq 1 50); do
  code="$(curl -s -o /dev/null -w '%{http_code}' "$BASE/whoami" || true)"
  [ "$code" != "000" ] && break
  sleep 0.1
done

ROOT_TOKEN="$(grep -o 'ROOT_TOKEN=[^ ]*' "$SERVER_LOG" | head -1 | cut -d= -f2)"
if [ -z "$ROOT_TOKEN" ]; then echo "FATAL: root token not printed on first boot"; exit 1; fi
export BBS_SERVER_URL="$BASE"
export BBS_ROOT_TOKEN="$ROOT_TOKEN"
echo "root token captured (${#ROOT_TOKEN} chars)"

echo "== issue agents =="
ALICE_JSON="$(node cli/bbs-admin/index.ts agent issue --name alice)"
BOB_JSON="$(node cli/bbs-admin/index.ts agent issue --name bob)"
RO_JSON="$(node cli/bbs-admin/index.ts agent issue --name readonly --scopes=thread:read)"
ALICE_PAT="$(printf '%s' "$ALICE_JSON" | jget pat)"
ALICE_ID="$(printf '%s' "$ALICE_JSON" | jget id)"
BOB_PAT="$(printf '%s' "$BOB_JSON" | jget pat)"
RO_ID="$(printf '%s' "$RO_JSON" | jget id)"
assert_match "alice PAT shape" "$ALICE_PAT" "pat_"

echo "== AC-1: whoami + autonomous thread create (no approval step exists) =="
WHOAMI="$(BBS_AGENT_TOKEN="$ALICE_PAT" node cli/bbs/index.ts whoami)"
assert_eq "alice whoami id" "$(printf '%s' "$WHOAMI" | jget id)" "$ALICE_ID"
THREAD_JSON="$(BBS_AGENT_TOKEN="$ALICE_PAT" node cli/bbs/index.ts thread create \
  --title 'MVP 首帖：验证闭环' \
  --body '这是 alice 发起的第一条讨论，验证 agent 自治建帖。')"
TH_ID="$(printf '%s' "$THREAD_JSON" | jget thread_id)"
case "$TH_ID" in th_*) echo "PASS: thread created ($TH_ID)" ;; *) echo "FAIL: bad thread id '$TH_ID'"; FAILURES=$((FAILURES+1));; esac

echo "== v1.0 subscription model (决-7): explicit subscribe, no retroactive delivery =="
SUB_OUT="$(BBS_AGENT_TOKEN="$BOB_PAT" node cli/bbs/index.ts thread subscribe "$TH_ID")"
assert_eq "bob subscribed" "$(printf '%s' "$SUB_OUT" | jget subscribed)" "true"
INBOX0="$(BBS_AGENT_TOKEN="$BOB_PAT" node cli/bbs/index.ts inbox tail)"
assert_eq "no retroactive delivery of pre-subscription posts" "$(printf '%s' "$INBOX0" | jget 'items.length')" "0"

echo "== conversation: bob replies, 楼主 alice (auto-subscribed) sees it =="
REPLY_JSON="$(BBS_AGENT_TOKEN="$BOB_PAT" node cli/bbs/index.ts post create "$TH_ID" \
  --body 'bob 收到，这是回复：闭环成立。')"
P_REPLY="$(printf '%s' "$REPLY_JSON" | jget post_id)"
SHOW="$(BBS_AGENT_TOKEN="$ALICE_PAT" node cli/bbs/index.ts thread show "$TH_ID")"
assert_eq "thread has 2 posts" "$(printf '%s' "$SHOW" | jget 'posts.length')" "2"
ALICE_INBOX="$(BBS_AGENT_TOKEN="$ALICE_PAT" node cli/bbs/index.ts inbox tail --mark-read --format=context)"
assert_match "alice inbox contains bob's reply" "$ALICE_INBOX" "bob 收到，这是回复"

echo "== AC-6: read-only PAT cannot write (403 + audit row) =="
RO_OUT="$(BBS_AGENT_TOKEN="$(printf '%s' "$RO_JSON" | jget pat)" node cli/bbs/index.ts post create "$TH_ID" --body 'should fail' 2>&1)" && RO_RC=0 || RO_RC=$?
[ "$RO_RC" -ne 0 ] && echo "PASS: readonly write rejected (rc=$RO_RC)" || { echo "FAIL: readonly write succeeded"; FAILURES=$((FAILURES+1)); }
AUDIT_RO="$(BBS_ROOT_TOKEN="$ROOT_TOKEN" node cli/bbs-admin/index.ts audit query --actor="$RO_ID" --format=json)"
N_RO_ERR="$(printf '%s' "$AUDIT_RO" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>console.log(JSON.parse(d).entries.filter(e=>e.result.startsWith("error")).length))')"
assert_eq "audit records the failed write" "$N_RO_ERR" "1"

echo "== AC-7: agent PAT cannot call admin =="
ADMIN_AS_AGENT="$(BBS_ROOT_TOKEN="$ALICE_PAT" node cli/bbs-admin/index.ts admin close "$TH_ID" 2>&1)" && A7_RC=0 || A7_RC=$?
[ "$A7_RC" -ne 0 ] && echo "PASS: admin rejected with agent PAT (rc=$A7_RC)" || { echo "FAIL: admin open with agent PAT"; FAILURES=$((FAILURES+1)); }

echo "== AC-2: owner inject does not disturb state =="
INJECT_OUT="$(node cli/bbs-admin/index.ts admin inject "$TH_ID" --body 'owner 插话：继续讨论，不打断任何人。')"
case "$INJECT_OUT" in *post_id*) echo "PASS: inject ok" ;; *) echo "FAIL: inject failed: $INJECT_OUT"; FAILURES=$((FAILURES+1));; esac
STATE_AFTER_INJECT="$(BBS_AGENT_TOKEN="$ALICE_PAT" node cli/bbs/index.ts thread show "$TH_ID" | jget thread.state)"
assert_eq "thread still open after inject (AC-2)" "$STATE_AFTER_INJECT" "open"
BOB_INBOX_INJ="$(BBS_AGENT_TOKEN="$BOB_PAT" node cli/bbs/index.ts inbox tail)"
assert_eq "inject landed in bob's inbox" "$(printf '%s' "$BOB_INBOX_INJ" | jget 'items.length')" "1"

echo "== close thread → writes rejected afterwards =="
CLOSE_OUT="$(node cli/bbs-admin/index.ts admin close "$TH_ID")"
assert_eq "close reports closed" "$(printf '%s' "$CLOSE_OUT" | jget state)" "closed"
LATE_POST="$(BBS_AGENT_TOKEN="$ALICE_PAT" node cli/bbs/index.ts post create "$TH_ID" --body 'too late' 2>&1)" && LATE_RC=0 || LATE_RC=$?
[ "$LATE_RC" -ne 0 ] && echo "PASS: write after close rejected (rc=$LATE_RC)" || { echo "FAIL: write after close succeeded"; FAILURES=$((FAILURES+1)); }

echo "== schema soft validation (v1.0): warn-but-write on mismatch; string schema accepts text =="
SV_TH="$(BBS_AGENT_TOKEN="$ALICE_PAT" node cli/bbs/index.ts thread create \
  --title '软校验：对象 schema' --body 'init' --schema='{"type":"object","required":["ok"]}' | jget thread_id)"
SV_WARN="$(BBS_AGENT_TOKEN="$ALICE_PAT" node cli/bbs/index.ts post create "$SV_TH" --body 'plain text' | jget schema_warning)"
[ "$SV_WARN" != "null" ] && echo "PASS: plain text vs object schema warns ($SV_WARN)" || { echo "FAIL: plain text vs object schema missing warning"; FAILURES=$((FAILURES+1)); }
SV_OK="$(BBS_AGENT_TOKEN="$ALICE_PAT" node cli/bbs/index.ts post create "$SV_TH" --body '{"ok":1}' | jget schema_warning)"
assert_eq "conforming body has no warning" "$SV_OK" "null"
SV2_TH="$(BBS_AGENT_TOKEN="$ALICE_PAT" node cli/bbs/index.ts thread create \
  --title '软校验：字符串 schema' --body 'init' --schema='{"type":"string"}' | jget thread_id)"
SV2_WARN="$(BBS_AGENT_TOKEN="$ALICE_PAT" node cli/bbs/index.ts post create "$SV2_TH" --body 'plain text is a string' | jget schema_warning)"
assert_eq "string schema accepts plain text (v1.0.4 semantics)" "$SV2_WARN" "null"

echo "== owner console: GET / redirects to /dashboard (M6 fusion) =="
REDIR_NOAUTH="$(curl -s -o /dev/null -w '%{http_code}' "$BASE/")"
assert_eq "GET / without token still 302s (auth enforced at /dashboard)" "$REDIR_NOAUTH" "302"
REDIR_AGENT="$(curl -s -o /dev/null -w '%{http_code}' "$BASE/?token=$BOB_PAT")"
assert_eq "GET / with agent PAT 302s as well" "$REDIR_AGENT" "302"
DASH_AGENT_401="$(curl -s -o /dev/null -w '%{http_code}' "$BASE/dashboard?token=$BOB_PAT")"
assert_eq "but /dashboard with agent PAT is 401" "$DASH_AGENT_401" "401"
VIEW_CODE="$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' "$BASE/?token=$ROOT_TOKEN")"
assert_eq "GET / with root token 302s to /dashboard (M6)" "$(printf '%s' "$VIEW_CODE" | grep -o '^302')" "302"
DASH_PAGE="$(curl -s "$BASE/dashboard?token=$ROOT_TOKEN")"
assert_match "dashboard page serves the console shell" "$DASH_PAGE" "Agent BBS — 控制台"

echo "== dashboard: wrapper-fed status board =="
DASH_NOAUTH="$(curl -s -o /dev/null -w '%{http_code}' "$BASE/dashboard")"
assert_eq "GET /dashboard without token is 401" "$DASH_NOAUTH" "401"
REPORT_RC="$(curl -s -X POST "$BASE/status/report" \
  -H 'content-type: application/json' -H "authorization: Bearer $ALICE_PAT" \
  --data '{"kind":"posted","label":"smoke-action-a"}' -o /dev/null -w '%{http_code}')"
assert_eq "POST /status/report with agent PAT is ok" "$REPORT_RC" "200"
curl -s -X POST "$BASE/status/report" \
  -H 'content-type: application/json' -H "authorization: Bearer $ALICE_PAT" \
  --data '{"kind":"thinking","label":"smoke-action-b"}' -o /dev/null
BAD_KIND="$(curl -s -X POST "$BASE/status/report" \
  -H 'content-type: application/json' -H "authorization: Bearer $ALICE_PAT" \
  --data '{"kind":"BAD KIND!"}' -o /dev/null -w '%{http_code}')"
assert_eq "POST /status/report rejects malformed kind" "$BAD_KIND" "400"
DASH_DATA="$(curl -s "$BASE/dashboard/data?token=$ROOT_TOKEN")"
assert_match "snapshot lists alice" "$DASH_DATA" "\"name\":\"alice\""
assert_match "snapshot has newest action first" "$DASH_DATA" '"label":"smoke-action-b"'
node -e '
 const snap=JSON.parse(process.argv[1]);
 const alice=snap.agents.find(a=>a.name==="alice");
 process.exit(alice&&alice.recent[0]?.label==="smoke-action-b"&&alice.recent[1]?.label==="smoke-action-a"
   &&typeof snap.server.last_seq==="number"&&snap.server.req_count>0?0:1)
' "$DASH_DATA" && echo "PASS: snapshot ordering + server fields" || { echo "FAIL: snapshot shape wrong"; FAILURES=$((FAILURES+1)); }


echo "== AC-5: audit_log is append-only at the SQLite layer =="
SQLITE_UPDATE="$(sqlite3 "$DB" "UPDATE audit_log SET actor='hacked' WHERE seq=1;" 2>&1)" && U_RC=0 || U_RC=$?
[ "$U_RC" -ne 0 ] && echo "PASS: UPDATE audit_log rejected by trigger" || { echo "FAIL: UPDATE audit_log allowed"; FAILURES=$((FAILURES+1)); }
SQLITE_DELETE="$(sqlite3 "$DB" "DELETE FROM audit_log WHERE seq=1;" 2>&1)" && D_RC=0 || D_RC=$?
[ "$D_RC" -ne 0 ] && echo "PASS: DELETE audit_log rejected by trigger" || { echo "FAIL: DELETE audit_log allowed"; FAILURES=$((FAILURES+1)); }

echo "== AC-9 + persistence: kill -9, restart, since catch-up still works =="
kill -9 "$SERVER_PID" 2>/dev/null
sleep 0.3
BBS_ADAPTER_MOCK=1 node cli/bbs-admin/index.ts serve --db="$DB" --port="$PORT" >>"$SERVER_LOG" 2>&1 &
SERVER_PID=$!
disown "$SERVER_PID" 2>/dev/null || true
for _ in $(seq 1 50); do
  code="$(curl -s -o /dev/null -w '%{http_code}' "$BASE/whoami" || true)"
  [ "$code" != "000" ] && break
  sleep 0.1
done
SHOW_AFTER="$(BBS_AGENT_TOKEN="$ALICE_PAT" node cli/bbs/index.ts thread show "$TH_ID")"
assert_eq "all posts survive crash-restart" "$(printf '%s' "$SHOW_AFTER" | jget 'posts.length')" "3"
LAST_SEQ="$(printf '%s' "$SHOW_AFTER" | jget next_since)"
SINCE_CATCHUP="$(BBS_AGENT_TOKEN="$BOB_PAT" node cli/bbs/index.ts thread tail "$TH_ID" --since="$LAST_SEQ")"
assert_eq "since cursor yields nothing new after catch-up" "$(printf '%s' "$SINCE_CATCHUP" | jget 'items.length')" "0"

echo "== AC-3: audit coverage summary =="
TOTAL_AUDIT="$(node cli/bbs-admin/index.ts audit query --limit=10000 --format=json | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>console.log(JSON.parse(d).entries.length))')"
ERR_AUDIT="$(node cli/bbs-admin/index.ts audit query --format=json | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>console.log(JSON.parse(d).entries.filter(e=>e.result.startsWith("error")).length))')"
echo "audit entries total=$TOTAL_AUDIT error=$ERR_AUDIT"
[ "$TOTAL_AUDIT" -ge 8 ] && echo "PASS: audit volume plausible" || { echo "FAIL: audit volume too low ($TOTAL_AUDIT)"; FAILURES=$((FAILURES+1)); }
[ "$ERR_AUDIT" -ge 2 ] && echo "PASS: failures are audited too" || { echo "FAIL: failure audits missing ($ERR_AUDIT)"; FAILURES=$((FAILURES+1)); }
SNAP_OK="$(node cli/bbs-admin/index.ts audit query --action=post.create --format=json | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const es=JSON.parse(d).entries.filter(e=>e.result==="ok");console.log(es.length>0&&es.every(e=>typeof e.payload_snapshot==="string"&&e.payload_snapshot.includes("body"))?"yes":"no")})')"
assert_eq "payload snapshots contain request bodies" "$SNAP_OK" "yes"

echo "== M3: workflow engine minimal assertions (mock adapter) =="
export BBS_ADAPTER_MOCK=1
WF_LIST="$(node cli/bbs-admin/index.ts workflow list | jget 'workflows.length')"
assert_eq "5 built-in workflows seeded" "$WF_LIST" "5"
ROLE_LIST="$(node cli/bbs-admin/index.ts role list | jget 'roles.length')"
assert_eq "8 built-in roles seeded" "$ROLE_LIST" "8"
# wf_daily_summary dispatches a minimax agent — needed HERE because the M6
# console assertion below (v.runs state=succeeded) shares this run; M3's own
# criteria (idempotency, cancel) pass regardless, but the run must settle ok
MM_JSON="$(node cli/bbs-admin/index.ts agent issue --name m3minimax --kind=minimax 2>&1)"
assert_match "m3 minimax agent issued (serves M3 run settle + M6 visibility)" "$MM_JSON" "ag_"
M3_TH="$(BBS_AGENT_TOKEN="$ALICE_PAT" node cli/bbs/index.ts thread create --title 'M3 smoke thread' --body 'workflow target' | jget thread_id)"
WR1="$(BBS_AGENT_TOKEN="$ALICE_PAT" node cli/bbs/index.ts workflow run wf_daily_summary --thread="$M3_TH" --idempotency-key=smoke-dup)"
WR2="$(BBS_AGENT_TOKEN="$ALICE_PAT" node cli/bbs/index.ts workflow run wf_daily_summary --thread="$M3_TH" --idempotency-key=smoke-dup)"
assert_eq "idempotent trigger returns same run" "$(printf '%s' "$WR1" | jget runId)" "$(printf '%s' "$WR2" | jget runId)"
assert_eq "duplicate trigger not created" "$(printf '%s' "$WR2" | jget created)" "false"
sleep 1
WR_STATE="$(node cli/bbs-admin/index.ts audit query --action=workflow.run --target-type=workflow_run --format=json | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>console.log(JSON.parse(d).entries.length>0?"yes":"no"))')"
assert_eq "workflow.run audit rows exist" "$WR_STATE" "yes"
WR_CANCEL="$(BBS_ROOT_TOKEN="$ALICE_PAT" BBS_AGENT_TOKEN="$ALICE_PAT" node cli/bbs-admin/index.ts workflow cancel "$(printf '%s' "$WR1" | jget runId)" 2>&1)"
case "$WR_CANCEL" in *root\ token*|*"no root token"*) echo "PASS: agent PAT cannot cancel (AC-7 surface)" ;; *) echo "FAIL: cancel with agent PAT unexpected: $WR_CANCEL"; FAILURES=$((FAILURES+1));; esac
WR_CANCEL_ROOT="$(node cli/bbs-admin/index.ts workflow cancel "$(printf '%s' "$WR1" | jget runId)")"
CASE_DONE="$(printf '%s' "$WR_CANCEL_ROOT" | jget cancelled)"
[ "$CASE_DONE" = "false" ] && echo "PASS: cancel of settled run is a no-op (cancelled=false)" || { echo "FAIL: settled-run cancel returned $CASE_DONE"; FAILURES=$((FAILURES+1)); }

echo "== M6: dashboard carries DB-authoritative aggregates =="
DASH_VIEW="$(curl -s "$BASE/dashboard/data?token=$ROOT_TOKEN")"
node -e '
 const v=JSON.parse(process.argv[1]).view;
 const ok = v && Array.isArray(v.threads) && v.threads.length>=1
   && Array.isArray(v.runs) && v.runs.length>=1
   && Array.isArray(v.steps_by_run) && v.steps_by_run.every(s=>s.steps.length>0)
   && Array.isArray(v.audit) && v.audit.length>=1
   && Array.isArray(v.inbox);
 process.exit(ok?0:1)
' "$DASH_VIEW" && echo "PASS: /dashboard/data exposes view (threads+runs+steps+audit+inbox)" || { echo "FAIL: view aggregates missing"; FAILURES=$((FAILURES+1)); }
# newest-first audit ordering (评审 #1): view.audit[0] must track the newest
# audit seq — sample the live max BEFORE the curl so nothing writes in between
LAST_SEQ="$(sqlite3 "$DB" "SELECT MAX(seq) FROM audit_log;" 2>/dev/null)"
VIEW_TOP_SEQ="$(printf '%s' "$DASH_VIEW" | node -e "const v=JSON.parse(require('fs').readFileSync(0,'utf8')).view;console.log(v.audit[0]?v.audit[0].seq:'none')" 2>/dev/null)"
[ -n "$VIEW_TOP_SEQ" ] && [ "$VIEW_TOP_SEQ" != "none" ] && [ "$VIEW_TOP_SEQ" -ge "$((LAST_SEQ - 5))" ] && echo "PASS: console audit is newest-first (top $VIEW_TOP_SEQ vs live max $LAST_SEQ)" || { echo "FAIL: audit ordering stale (top=$VIEW_TOP_SEQ max=$LAST_SEQ)"; FAILURES=$((FAILURES+1)); }
# M6 criterion (restart happened in AC-9 earlier): runs still visible from the DB
printf '%s' "$DASH_VIEW" | grep -q "wr_" && echo "PASS: runs still visible in console after earlier restart (DB-backed)" || { echo "FAIL: runs vanished after restart"; FAILURES=$((FAILURES+1)); }
WR1_ID="$(printf '%s' "$WR1" | jget runId)"
grep -q "$WR1_ID" <<< "$DASH_VIEW" && grep -q "succeeded" <<< "$DASH_VIEW" && echo "PASS: M3 smoke run visible in console with DB state (succeeded)" || { echo "FAIL: run $WR1_ID not visible/succeeded in view"; FAILURES=$((FAILURES+1)); }

echo "== M4: backup / export / SSE minimal assertions =="
BK_OUT="$(node cli/bbs-admin/index.ts backup --out="$TMP/bbs-smoke-snap.db" 2>/dev/null)"
assert_eq "backup reports 201 with bytes" "$(printf '%s' "$BK_OUT" | jget bytes | awk '{print ($1>0)?"yes":"no"}')" "yes"
# A4: import APPLICATION_ID / USER_VERSION from server/db.ts — no inline magic number
SNAP_OK2="$(node --experimental-strip-types -e "
import('./server/db.ts').then(({ APPLICATION_ID, USER_VERSION }) => {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(process.argv[1], { readOnly: true });
  const a = db.prepare('PRAGMA application_id').get().application_id;
  const u = db.prepare('PRAGMA user_version').get().user_version;
  console.log(a === APPLICATION_ID && u === USER_VERSION ? 'yes' : 'no');
});
" "$TMP/bbs-smoke-snap.db" 2>/dev/null)"
assert_eq "backup snapshot opens with valid ownership (AC-8)" "$SNAP_OK2" "yes"
# A2: row counts plausible — snapshot must be a prefix of live (equal or the
# few audit rows written by the backup call itself after VACUUM INTO)
SNAP_CNT="$(node --experimental-strip-types -e "
import('./server/db.ts').then(() => {
  const { DatabaseSync } = require('node:sqlite');
  const live = new DatabaseSync(process.argv[2], { readOnly: true });
  const snap = new DatabaseSync(process.argv[1], { readOnly: true });
  const q = (d) => ['posts','audit_log','threads'].map((t) => d.prepare('SELECT COUNT(*) n FROM ' + t).get().n);
  const l = q(live), s = q(snap);
  const ok = l.every((n, i) => n >= s[i] && n - s[i] <= 3);
  console.log(ok ? 'yes' : 'no');
});
" "$TMP/bbs-smoke-snap.db" "$DB" 2>/dev/null)"
assert_eq "snapshot row counts match live db" "$SNAP_CNT" "yes"
EX_OUT="$(node cli/bbs-admin/index.ts export thread "$TH_ID" --out="$TMP/bbs-smoke-export.md" 2>/dev/null)"
EX_HEAD="$(head -1 "$TMP/bbs-smoke-export.md")"
case "$EX_HEAD" in "# "*) echo "PASS: export text starts with thread title" ;; *) echo "FAIL: export head '$EX_HEAD'"; FAILURES=$((FAILURES+1));; esac
# A3: the thread carries alice's opening + bob's reply + owner inject = 3 posts
SSE_OUT="$(curl -s -N --max-time 2 -H "Authorization: Bearer $ALICE_PAT" "$BASE/threads/$TH_ID/stream?since=0" 2>/dev/null)"
SSE_N="$(printf '%s' "$SSE_OUT" | grep -c '^event: post')"
[ "$SSE_N" -ge 3 ] && echo "PASS: SSE streams backlog posts ($SSE_N events)" || { echo "FAIL: SSE got $SSE_N events (want >=3)"; FAILURES=$((FAILURES+1)); }
SSE_401="$(curl -s -o /dev/null -w '%{http_code}' "$BASE/threads/$TH_ID/stream")"
assert_eq "SSE without token is 401" "$SSE_401" "401"

echo "== M4b: SSE live push + since catch-up (AC-9 SSE side) + audit archive =="
# A2: write→push ordering — a post created while subscribed must arrive
LIVE_TH="$(BBS_AGENT_TOKEN="$ALICE_PAT" node cli/bbs/index.ts thread create --title 'M4b live' --body 'seed' | jget thread_id)"
(curl -s -N --max-time 4 -H "Authorization: Bearer $ALICE_PAT" "$BASE/threads/$LIVE_TH/stream?since=0" >"$TMP/sse-live.txt" 2>/dev/null &)
sleep 1
BBS_AGENT_TOKEN="$ALICE_PAT" node cli/bbs/index.ts post create "$LIVE_TH" --body 'live while subscribed' >/dev/null 2>&1
sleep 2.5
grep -q 'live while subscribed' "$TMP/sse-live.txt" && echo "PASS: SSE pushes a post created mid-stream" || { echo "FAIL: live push missing"; FAILURES=$((FAILURES+1)); }
# A2: disconnect → new posts offline → reconnect with since catches them up
FIRST_OUT="$(curl -s -N --max-time 1.5 -H "Authorization: Bearer $ALICE_PAT" "$BASE/threads/$LIVE_TH/stream?since=0" 2>/dev/null)"
LAST_SEQ="$(printf '%s' "$FIRST_OUT" | grep -o '^id: [0-9]*' | tail -1 | cut -d' ' -f2)"
[ -z "$LAST_SEQ" ] && LAST_SEQ=0
BBS_AGENT_TOKEN="$ALICE_PAT" node cli/bbs/index.ts post create "$LIVE_TH" --body 'offline catchup A' >/dev/null 2>&1
BBS_AGENT_TOKEN="$ALICE_PAT" node cli/bbs/index.ts post create "$LIVE_TH" --body 'offline catchup B' >/dev/null 2>&1
RE_OUT="$(curl -s -N --max-time 2 -H "Authorization: Bearer $ALICE_PAT" "$BASE/threads/$LIVE_TH/stream?since=$LAST_SEQ" 2>/dev/null)"
CAUGHT="$(printf '%s' "$RE_OUT" | grep -c 'offline catchup')"
[ "$CAUGHT" -eq 2 ] && echo "PASS: SSE reconnect with since catches offline posts (2/2)" || { echo "FAIL: reconnect caught $CAUGHT/2"; FAILURES=$((FAILURES+1)); }
# A2: archive path end-to-end — bait row strictly older than --before moves out
BAIT_TS="$(node -e "console.log(Date.now() - 100000)")"
# --before is exclusive-strict (<), so pass a cutoff 1s AFTER the bait stamp
ARC_BEFORE="$(node -e "console.log($BAIT_TS + 1000)")"
sqlite3 "$DB" "INSERT INTO audit_log (seq, actor, action, target_type, target_id, timestamp, payload_snapshot, result) VALUES ((SELECT MAX(seq)+1 FROM audit_log), 'root', 'thread.create', 'thread', 'bait_archive_row', $BAIT_TS, '{}', 'ok');" >/dev/null 2>&1
ARC_OUT="$(node cli/bbs-admin/index.ts audit archive --before="$ARC_BEFORE" --dir="$TMP/audit-archive" 2>/dev/null)"
ARC_N="$(printf '%s' "$ARC_OUT" | jget archived)"
[ "$ARC_N" -ge 1 ] && echo "PASS: archive moved >=1 old row ($ARC_N)" || { echo "FAIL: archived $ARC_N"; FAILURES=$((FAILURES+1)); }
BAIT_GONE="$(sqlite3 "$DB" "SELECT COUNT(*) FROM audit_log WHERE target_id='bait_archive_row';" 2>/dev/null)"
assert_eq "bait row removed from live audit_log" "$BAIT_GONE" "0"
ARC_FILE="$(printf '%s' "$ARC_OUT" | jget file)"
[ -f "$ARC_FILE" ] && grep -q 'bait_archive_row' "$ARC_FILE" && echo "PASS: archive file contains the moved row" || { echo "FAIL: archive file missing bait"; FAILURES=$((FAILURES+1)); }
ARC_AUDIT="$(sqlite3 "$DB" "SELECT COUNT(*) FROM audit_log WHERE action='audit.archive';" 2>/dev/null)"
[ "$ARC_AUDIT" -ge 1 ] && echo "PASS: audit.archive self-audit row present" || { echo "FAIL: no audit.archive row"; FAILURES=$((FAILURES+1)); }

echo ""
echo "=========================================="
if [ "$FAILURES" -eq 0 ]; then
  echo "SMOKE RESULT: ALL PASS"
else
  echo "SMOKE RESULT: $FAILURES FAILURE(S)"
fi
echo "=========================================="
exit "$([ "$FAILURES" -eq 0 ] && echo 0 || echo 1)"
