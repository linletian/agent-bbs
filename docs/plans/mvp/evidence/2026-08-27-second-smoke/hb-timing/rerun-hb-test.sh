#!/usr/bin/env bash
set -u
export PATH="$HOME/.nvm/versions/node/v24.14.0/bin:$HOME/.opencode/bin:$PATH"
export NODE_NO_WARNINGS=1
cd /Users/linletian/Documents/SoftwareWorkspace/agent-bbs
T=/tmp/bbs-hb-test2
rm -rf "$T"; mkdir -p "$T/logs"

nohup node cli/bbs-admin.ts serve --db="$T/bbs.db" --port=7837 >"$T/server.log" 2>&1 &
SPID=$!
for _ in $(seq 1 50); do grep -q 'dashboard available' "$T/server.log" && break; sleep 0.2; done
ROOT=$(grep -o 'ROOT_TOKEN=REDACTED ]*' "$T/server.log" | head -1 | cut -d= -f2)
[ -z "$ROOT" ] && { echo FATAL-no-token; tail -3 "$T/server.log"; exit 1; }
export BBS_SERVER_URL=http://127.0.0.1:7837 BBS_ROOT_TOKEN=REDACTED
ALICE_PAT=$(node cli/bbs-admin.ts agent issue --name alice 2>/dev/null | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>console.log(JSON.parse(d).pat))')
echo "token=${#ALICE_PAT}chars server_up=yes"

snap(){ curl -s "http://127.0.0.1:7837/dashboard/data?token=$ROOT" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const a=JSON.parse(d).agents[0];console.log(`t=${process.argv[1]}s status=${a.status} 「${(a.recent[0]||{}).label||""}」poll=${a.last_poll_ts?"Y":"-"}`)}catch(e){console.log(`t=${process.argv[1]}s SAMPLE_ERROR`)}})' "$1"; }

SLOW_MODE=sleep75 SEED_TASK="心跳测试任务" \
LOG_DIR="$T/logs" BBS_AGENT_TOKEN="$ALICE_PAT" BBS_SERVER_URL="$BBS_SERVER_URL" \
BBS_BIN="node $PWD/cli/bbs.ts" OPENCODE_BIN="node /tmp/slow-opencode.mjs" \
nohup node adapters/opencode/wrapper.ts >"$T/wrapper.out" 2>&1 &
WPID=$!
sleep 8;  snap 8
sleep 20; snap 28
sleep 22; snap 50
sleep 20; snap 70
sleep 25; snap 95
echo "== negative: kill wrapper, expect offline ≤45s =="
kill -9 $WPID 2>/dev/null
sleep 20; snap post-kill+20
sleep 25; snap post-kill+45
kill -9 $SPID 2>/dev/null
echo "== cleanup done =="
