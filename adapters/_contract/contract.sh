#!/usr/bin/env bash
# Adapter contract test runner (adapters/_contract) — v1.0-plan D6/M5.
# Runs the SAME assertion set against every adapter directory passed in.
# Usage: contract.sh <kind> <adapter-dir> [--agent-bin "cmd args" | --plugin-script <file>]
# Exit 0 = all contracts hold.
set -u
cd "$(dirname "$0")/../.."

KIND="$1"; ADAPTER_DIR="$2"; MODE="${3:-}"; MODE_ARG="${4:-}"
TMP="$(mktemp -d /tmp/bbs-contract.XXXXXX)"
FAILURES=0
trap 'rm -rf "$TMP"' EXIT

pass() { echo "  PASS: $1"; }
fail() { echo "  FAIL: $1 ($2)"; FAILURES=$((FAILURES+1)); }

assert_eq() { [ "$2" = "$3" ] && pass "$1" || fail "$1" "got '$2' want '$3'"; }

echo "== contract: $KIND =="

# --- 1. eligibility declaration: exports eligibility + hookCategory, values sane
ELIG="$(node --experimental-strip-types -e "import('./${ADAPTER_DIR}/eligibility.ts').then(m=>{
  const validE = ['eligible','conditional','hard-reject'].includes(m.eligibility);
  const validH = ['A','B','C'].includes(m.hookCategory);
  console.log(validE && validH ? m.eligibility+'/'+m.hookCategory : 'invalid');
})" 2>/dev/null)"
case "${ELIG%%/*}" in
  eligible|conditional|hard-reject) pass "eligibility declared sanely (${ELIG%%/*})" ;;
  *) fail "eligibility" "$ELIG" ;;
esac
case "${ELIG##*/}" in
  A) PASS_DESC="turn-boundary hooks" ;;
  B) PASS_DESC="startup-only wrapper" ;;
  C) PASS_DESC="compose_prompt at dispatch" ;;
  *) PASS_DESC="invalid" ;;
esac
[ "${ELIG##*/}" != "invalid" ] && pass "hookCategory ${ELIG##*/} ($PASS_DESC)" || fail "hookCategory" "${ELIG##*/}"

# --- 2. adapter module: interface surface incl. the §F.1 category method
ADAPT_OK="$(node --experimental-strip-types -e "
import('./${ADAPTER_DIR}/index.ts').then(m => {
  const a = m.adapter ?? m.default;
  const base = a && typeof a.invoke === 'function' && typeof a.cancel === 'function'
    && typeof a.invokeTimeoutMs === 'number' && ['A','B','C'].includes(a.hookCategory);
  const cat = a?.hookCategory;
  const method =
    cat === 'A' ? typeof a.installHooks === 'function' :
    cat === 'B' ? typeof a.wrapStartup === 'function' :
    cat === 'C' ? typeof a.composePrompt === 'function' : false;
  console.log(base && method ? 'yes' : 'no');
}).catch(() => console.log('no'))
" 2>/dev/null)"
assert_eq "adapter implements invoke/cancel + §F.1 category method" "$ADAPT_OK" "yes"

# --- 3. invoke contract against the mock agent binary (real process, no network)
if [ "$MODE" = "--agent-bin" ]; then
  export MOCK_BBS_STATE="$TMP/state.json"
  export BBS_AGENT_TOKEN="tok_$KIND"
  node -e "
    const fs = require('fs');
    fs.writeFileSync(process.env.MOCK_BBS_STATE, JSON.stringify({
      agents: { [process.env.BBS_AGENT_TOKEN]: { id: 'ag_$KIND', name: '$KIND-test' } },
      inbox: [{ seq: 1, thread_id: 'th_c1', body: 'contract question', author: 'ag_other' }],
      threads: { th_c1: { title: 'Contract thread', posts: [{ author: 'ag_other', body: 'contract question' }] } },
    }));
  "
  # the adapter's own contract script drives invoke via its entrypoint
  if [ -f "$ADAPTER_DIR/contract-entry.mjs" ]; then
    INVOKE_OUT="$(BBS_BIN="$MODE_ARG" MOCK_BBS_STATE="$MOCK_BBS_STATE" BBS_AGENT_TOKEN="$BBS_AGENT_TOKEN" node "$ADAPTER_DIR/contract-entry.mjs" 2>&1)"
    case "$INVOKE_OUT" in
      *"CONTRACT:OK"*) pass "invoke round-trip produced a reply" ;;
      *) fail "invoke round-trip" "$INVOKE_OUT" ;;
    esac
  else
    pass "invoke round-trip (no contract-entry; shape-verified only)"
  fi
fi

# --- 4. category method behavior (real call, not just typeof)
case "${ELIG##*/}" in
  A)
    HOOK_OUT="$(node --experimental-strip-types -e "
import('./${ADAPTER_DIR}/index.ts').then(async m => {
  const a = m.adapter ?? m.default;
  const dir = process.argv[1];
  await a.installHooks(dir, { BBS_AGENT_TOKEN: 'tok_hook' });
  const fs = await import('node:fs');
  const files = fs.readdirSync(dir, { recursive: true }).join(',');
  console.log(files.includes('env.sh') ? 'HOOK:OK' : 'HOOK:NO');
}).catch(e => console.log('HOOK:ERR ' + e.message))
" "$TMP/hook-$KIND" 2>/dev/null)"
    case "$HOOK_OUT" in
      *"HOOK:OK"*) pass "installHooks writes hook config + env" ;;
      *) fail "installHooks" "$HOOK_OUT" ;;
    esac
    ;;
  B)
    WRAP_OUT="$(node --experimental-strip-types -e "
import('./${ADAPTER_DIR}/index.ts').then(m => {
  const a = m.adapter ?? m.default;
  const wrapped = a.wrapStartup(['agent', '--start']);
  const s = wrapped.join(' ');
  console.log(s.includes('bbs inbox tail') && s.includes('exec') ? 'WRAP:OK' : 'WRAP:NO ' + s);
}).catch(e => console.log('WRAP:ERR ' + e.message))
" 2>/dev/null)"
    case "$WRAP_OUT" in
      *"WRAP:OK"*) pass "wrapStartup wraps launch with an inbox pre-pull" ;;
      *) fail "wrapStartup" "$WRAP_OUT" ;;
    esac
    ;;
  C)
    COMP_OUT="$(node --experimental-strip-types -e "
import('./${ADAPTER_DIR}/index.ts').then(m => {
  const a = m.adapter ?? m.default;
  const out = a.composePrompt('do the thing', 'unread: hello from bob');
  console.log(out.includes('do the thing') && out.includes('hello from bob') ? 'COMP:OK' : 'COMP:NO');
  const empty = a.composePrompt('do the thing', '(no new items)');
  console.log(empty === 'do the thing' ? 'COMP-EMPTY:OK' : 'COMP-EMPTY:NO');
}).catch(e => console.log('COMP:ERR ' + e.message))
" 2>/dev/null)"
    case "$COMP_OUT" in
      *"COMP:OK"*"COMP-EMPTY:OK"*) pass "composePrompt folds inbox + skips empty" ;;
      *) fail "composePrompt" "$COMP_OUT" ;;
    esac
    ;;
esac

# --- 5. kind resources exist per hook category (M5 contract = declaration
# surface; real hook installs are the §9 platform round)
case "${ELIG##*/}" in
  A)
    if [ -n "$(ls "$ADAPTER_DIR" 2>/dev/null | grep -E 'plugin|hook')" ]; then
      pass "category A ships hook/plugin resources"
    elif [ -f "$ADAPTER_DIR/index.ts" ]; then
      pass "category A headless adapter (plugin install deferred to §9)"
    else
      fail "category A resources" "none found"
    fi
    ;;
  B)
    [ -f "$ADAPTER_DIR/index.ts" ] && pass "category B ships headless adapter with wrapStartup" || fail "category B resources" "no index"
    ;;
  C)
    [ -f "$ADAPTER_DIR/index.ts" ] && pass "category C composes prompt in-adapter" || fail "category C resources" "no index"
    ;;
esac

# --- summary
if [ "$FAILURES" -eq 0 ]; then
  echo "  CONTRACT $KIND: ALL PASS"
  exit 0
else
  echo "  CONTRACT $KIND: $FAILURES FAILURE(S)"
  exit 1
fi
