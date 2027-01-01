#!/usr/bin/env bash
# Real-binary e2e for ACP semantic capabilities:
# installed `cap` -> catalogd -> http-json -> live acp-server.
#
# This is intentionally an executable smoke harness, not a unit test. It registers
# the provider manifests into a real catalogd process, invokes cataloged ACP
# aliases through the public cap CLI, and records whether each capability
# passed, hit a known adapter limitation, hit an explicit precondition block, or
# exposed an unexplained/manifest failure.
#
# Ingesting an interface message sends real room mail, so it is opt-in: set
# CAP_ACP_E2E_REAL_AGENT=1.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
WORKDIR="$(mktemp -d "${TMPDIR:-/tmp}/cap-acp-smoke-XXXXXX")"
SOCK="$WORKDIR/catalogd.sock"
CATLOG="$WORKDIR/catalogd.log"
CATPID=""

PASS=0
FAIL=0
BLOCK=0
SKIP=0
DETAILS=()
MANIFEST_DEFECTS=()

SMOKE_ID="${SMOKE_ID:-cap-acp-$(date +%s)}"
ACP_BASE_URL="${ACP_BASE_URL:-http://127.0.0.1:18470}"
ACTOR="${ACTOR:-agent:smokey}"
HUMAN_ACTOR="${HUMAN_ACTOR:-human:smokey-e2e}"
SCOPE="${SCOPE:-agent:smokey:project:agent-control-plane:task:T-05186}"

SESSION_SCOPE="${SESSION_SCOPE:-agent:smokey:project:agent-control-plane:task:T-05186}"
LANE_REF="main"
GATEWAY_ID="cap-acp-smoke"
CONVERSATION_REF="channel:${SMOKE_ID}"
DELIVERY_ACK_ID=""
DELIVERY_FAIL_ID=""
DELIVERY_RETRY_ID=""
INTERFACE_BINDING_ID=""
CAP_ACP_E2E_REAL_AGENT="${CAP_ACP_E2E_REAL_AGENT:-0}"

truthy() {
  case "$1" in
    1|true|TRUE|yes|YES|on|ON)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

real_agent_e2e_enabled() {
  truthy "${CAP_ACP_E2E_REAL_AGENT}"
}

cleanup() {
  [ -n "$CATPID" ] && kill "$CATPID" 2>/dev/null
  if [ "${CAP_ACP_KEEP_WORKDIR:-0}" = "1" ]; then
    echo "keeping workdir: $WORKDIR"
    return
  fi
  rm -rf "$WORKDIR"
  return 0
}
trap cleanup EXIT

need() {
  command -v "$1" >/dev/null || {
    echo "missing required command: $1"
    exit 2
  }
}

run_cmd_timeout() {
  local timeout_sec="$1"
  local out="$2"
  local err="$3"
  shift 3
  rm -f "$out" "$err"
  "$@" >"$out" 2>"$err" &
  local pid=$!
  local elapsed=0
  while kill -0 "$pid" 2>/dev/null; do
    if [ "$elapsed" -ge "$timeout_sec" ]; then
      kill "$pid" 2>/dev/null
      wait "$pid" 2>/dev/null
      return 124
    fi
    sleep 1
    elapsed=$((elapsed + 1))
  done
  wait "$pid"
}

register_provider_manifest() {
  local provider="$1"
  local manifest="$ROOT/capabilities/provider.${provider}.yaml"
  local out="$WORKDIR/register-${provider}.json"
  local err="$WORKDIR/register-${provider}.err"

  run_cmd_timeout 30 "$out" "$err" cap --server "$SOCK" provider register "$manifest" --json
}

json_get() {
  local file="$1"
  local path="$2"
  python3 - "$file" "$path" <<'PY'
import json, sys
try:
    value = json.load(open(sys.argv[1]))
    for part in [p for p in sys.argv[2].split('.') if p]:
        if isinstance(value, list):
            value = value[int(part)]
        else:
            value = value[part]
    if value is None:
        print('')
    elif isinstance(value, (dict, list)):
        print(json.dumps(value, separators=(',', ':')))
    else:
        print(value)
except Exception:
    print('')
PY
}

json_find_key() {
  local file="$1"
  local key="$2"
  python3 - "$file" "$key" <<'PY'
import json, sys
needle = sys.argv[2]
try:
    root = json.load(open(sys.argv[1]))
except Exception:
    sys.exit(0)

def walk(v):
    if isinstance(v, dict):
        if needle in v and v[needle] is not None:
            return v[needle]
        for child in v.values():
            found = walk(child)
            if found is not None:
                return found
    elif isinstance(v, list):
        for child in v:
            found = walk(child)
            if found is not None:
                return found
    return None

found = walk(root)
if found is None:
    print('')
elif isinstance(found, (dict, list)):
    print(json.dumps(found, separators=(',', ':')))
else:
    print(found)
PY
}

write_input() {
  local alias="$1"
  local file="$2"
  ALIAS="$alias" \
  SMOKE_ID="$SMOKE_ID" \
  SESSION_SCOPE="$SESSION_SCOPE" \
  LANE_REF="$LANE_REF" \
  GATEWAY_ID="$GATEWAY_ID" \
  CONVERSATION_REF="$CONVERSATION_REF" \
  DELIVERY_ACK_ID="$DELIVERY_ACK_ID" \
  DELIVERY_FAIL_ID="$DELIVERY_FAIL_ID" \
  DELIVERY_RETRY_ID="$DELIVERY_RETRY_ID" \
  INTERFACE_BINDING_ID="$INTERFACE_BINDING_ID" \
  CAP_ACP_E2E_REAL_AGENT="$CAP_ACP_E2E_REAL_AGENT" \
  python3 - "$file" <<'PY'
import json, os, sys

a = os.environ['ALIAS']
smoke = os.environ['SMOKE_ID']
scope = os.environ['SESSION_SCOPE']
lane = os.environ['LANE_REF']
gateway = os.environ['GATEWAY_ID']
conversation = os.environ['CONVERSATION_REF']
delivery_ack = os.environ.get('DELIVERY_ACK_ID') or f'{smoke}-missing-delivery-ack'
delivery_fail = os.environ.get('DELIVERY_FAIL_ID') or f'{smoke}-missing-delivery-fail'
delivery_retry = os.environ.get('DELIVERY_RETRY_ID') or f'{smoke}-missing-delivery-retry'
binding_id = os.environ.get('INTERFACE_BINDING_ID') or ''
session_ref = {'scopeRef': scope, 'laneRef': lane}

payloads = {
    'acp.surface.bind.interface': {
        'sessionRef': session_ref, 'gatewayId': gateway, 'gatewayType': 'discord',
        'conversationRef': conversation, 'status': 'active',
    },
    'acp.session.ingest_interface_message': {
        'source': {
            'gatewayId': gateway, 'conversationRef': conversation,
            'messageRef': f'{smoke}-message-1', 'authorRef': 'discord:user:cap-acp-smoke',
        },
        'content': f'cap-acp interface smoke {smoke}',
    },
    'acp.publication.create.gateway_message': {
        'idempotencyKey': f'{smoke}:gateway-message:{delivery_ack or "seed"}',
        'text': f'cap-acp gateway message {smoke}', 'gatewayType': 'discord',
        'agentId': 'smokey', 'projectId': 'agent-control-plane', 'laneRef': lane,
        **({'bindingId': binding_id} if binding_id else {}),
    },
    'acp.effect.watch.gateway_deliveries': {'status': 'failed', 'gatewayId': gateway, 'limit': 50},
    'acp.effect.ack.gateway_delivery': {'deliveryRequestId': delivery_ack},
    'acp.effect.fail.gateway_delivery': {'deliveryRequestId': delivery_fail, 'code': 'cap_acp_smoke', 'message': smoke},
    'acp.effect.retry.gateway_delivery': {'deliveryRequestId': delivery_retry, 'requeuedBy': 'smokey'},
}

if a not in payloads:
    raise SystemExit(f'no payload for {a}')
json.dump(payloads[a], open(sys.argv[1], 'w'), separators=(',', ':'))
PY
}

record_pass() {
  local alias="$1"
  local reason="$2"
  PASS=$((PASS + 1))
  DETAILS+=("PASS  ${alias} - ${reason}")
  echo "PASS  ${alias} - ${reason}"
}

record_fail() {
  local alias="$1"
  local reason="$2"
  FAIL=$((FAIL + 1))
  DETAILS+=("FAIL  ${alias} - ${reason}")
  MANIFEST_DEFECTS+=("${alias}: ${reason}")
  echo "FAIL  ${alias} - ${reason}"
}

record_block() {
  local alias="$1"
  local kind="$2"
  local reason="$3"
  BLOCK=$((BLOCK + 1))
  DETAILS+=("${kind}  ${alias} - ${reason}")
  echo "${kind}  ${alias} - ${reason}"
}

record_skip() {
  local alias="$1"
  local reason="$2"
  SKIP=$((SKIP + 1))
  DETAILS+=("SKIP  ${alias} - ${reason}")
  echo "SKIP  ${alias} - ${reason}"
}

invoke_raw() {
  local alias="$1"
  local input="$2"
  local key="$3"
  local out="$4"
  local err="$5"
  local timeout_sec="${6:-45}"
  local actor="${7-$ACTOR}"

  rm -f "$out" "$err" "$out.status"
  (
    local args=(cap --server "$SOCK" invoke "$alias" --input "$input" --scope "$SCOPE")
    if [ -n "$actor" ]; then
      args+=(--actor "$actor")
    fi
    if [ -n "$key" ]; then
      args+=(--idempotency-key "$key")
    fi
    args+=(--json)
    "${args[@]}" >"$out" 2>"$err"
  ) &
  local pid=$!
  local elapsed=0
  while kill -0 "$pid" 2>/dev/null; do
    if [ "$elapsed" -ge "$timeout_sec" ]; then
      kill "$pid" 2>/dev/null
      wait "$pid" 2>/dev/null
      echo 124 >"$out.status"
      return 124
    fi
    sleep 1
    elapsed=$((elapsed + 1))
  done
  wait "$pid"
  local status=$?
  echo "$status" >"$out.status"
  return "$status"
}

assert_operation_succeeded() {
  local alias="$1"
  local opid="$2"
  [ -n "$opid" ] || {
    record_fail "$alias" "invoke succeeded without operationId"
    return 1
  }
  local opout="$WORKDIR/${alias//[^A-Za-z0-9_]/_}.op.json"
  local operr="$WORKDIR/${alias//[^A-Za-z0-9_]/_}.op.err"
  cap --server "$SOCK" operation status "$opid" --json >"$opout" 2>"$operr"
  local opstatus
  opstatus="$(json_get "$opout" status)"
  if [ "$opstatus" = "succeeded" ]; then
    return 0
  fi
  record_fail "$alias" "operation status for ${opid} was '${opstatus:-missing}' ($(tr '\n' ' ' <"$operr"))"
  return 1
}

run_cap() {
  local alias="$1"
  local persistence="$2"
  local key="${3:-}"
  local timeout_sec="${4:-45}"
  local actor="${5-$ACTOR}"
  local input="$WORKDIR/${alias//[^A-Za-z0-9_]/_}.input.json"
  local out="$WORKDIR/${alias//[^A-Za-z0-9_]/_}.json"
  local err="$WORKDIR/${alias//[^A-Za-z0-9_]/_}.err"

  write_input "$alias" "$input"
  invoke_raw "$alias" "$input" "$key" "$out" "$err" "$timeout_sec" "$actor"
  local rc=$?
  if [ "$rc" -eq 124 ]; then
    record_fail "$alias" "cap invoke timed out after ${timeout_sec}s"
    return 1
  fi

  local status
  status="$(json_get "$out" status)"
  if [ "$status" != "succeeded" ]; then
    local eclass ecode emsg stderr
    eclass="$(json_get "$out" error.class)"
    ecode="$(json_get "$out" error.code)"
    emsg="$(json_get "$out" error.message)"
    stderr="$(tr '\n' ' ' <"$err")"
    record_fail "$alias" "status=${status:-missing} class=${eclass:-missing} code=${ecode:-missing} message=${emsg:-$stderr}"
    return 1
  fi

  local opid
  opid="$(json_get "$out" operationId)"
  if [ "$persistence" = "operation_and_execution" ]; then
    assert_operation_succeeded "$alias" "$opid" || return 1
    if [ -n "$key" ]; then
      local replay="$WORKDIR/${alias//[^A-Za-z0-9_]/_}.replay.json"
      local replay_err="$WORKDIR/${alias//[^A-Za-z0-9_]/_}.replay.err"
      invoke_raw "$alias" "$input" "$key" "$replay" "$replay_err" "$timeout_sec" "$actor"
      local replay_status replay_opid
      replay_status="$(json_get "$replay" status)"
      replay_opid="$(json_get "$replay" operationId)"
      if [ "$replay_status" != "succeeded" ] || [ "$replay_opid" != "$opid" ]; then
        record_fail "$alias" "idempotency replay did not dedupe (first=${opid}, replay=${replay_opid:-missing}, status=${replay_status:-missing})"
        return 1
      fi
    fi
  fi

  record_pass "$alias" "status=succeeded${opid:+ op=${opid}}"
  return 0
}

seed_delivery() {
  local suffix="$1"
  local old_ack="$DELIVERY_ACK_ID"
  DELIVERY_ACK_ID="$suffix"
  local alias="acp.publication.create.gateway_message"
  local input="$WORKDIR/delivery-${suffix}.json"
  local out="$WORKDIR/delivery-${suffix}.out.json"
  local err="$WORKDIR/delivery-${suffix}.err"
  write_input "$alias" "$input"
  invoke_raw "$alias" "$input" "${SMOKE_ID}:delivery:${suffix}" "$out" "$err" 45
  DELIVERY_ACK_ID="$old_ack"
  local status
  status="$(json_get "$out" status)"
  if [ "$status" != "succeeded" ]; then
    echo ""
    return 0
  fi
  json_find_key "$out" deliveryRequestId
}

echo "== ACP capability http-json e2e =="
echo "SMOKE_ID=$SMOKE_ID"
echo "ACP_BASE_URL=$ACP_BASE_URL"
echo "ACP target: running dev server with namespaced throwaway data"
if real_agent_e2e_enabled; then
  echo "Real agent dispatch: enabled (CAP_ACP_E2E_REAL_AGENT=${CAP_ACP_E2E_REAL_AGENT})"
else
  echo "Real agent dispatch: skipped (set CAP_ACP_E2E_REAL_AGENT=1 to send room mail)"
fi

need cap
need catalogd
need python3
need curl

if ! curl -fsS "$ACP_BASE_URL/v1/mobile/health" >/dev/null 2>&1; then
  echo "FAIL: acp-server is not reachable at $ACP_BASE_URL"
  exit 1
fi

echo "== start catalogd with ACP_BASE_URL in process env =="
ACP_BASE_URL="$ACP_BASE_URL" catalogd --listen "$SOCK" >"$CATLOG" 2>&1 &
CATPID=$!
for _ in $(seq 1 40); do
  [ -S "$SOCK" ] && break
  sleep 0.2
done
[ -S "$SOCK" ] || {
  echo "FAIL: catalogd did not bind"
  cat "$CATLOG"
  exit 1
}

echo "== provider registration mode =="
echo "Registering full ACP provider manifest from capabilities/provider.acp.yaml."
if ! register_provider_manifest acp; then
  echo "FAIL: could not register full ACP provider manifest"
  cat "$WORKDIR/register-acp.err"
  exit 1
fi
echo "== invoke ACP capabilities =="

if run_cap "acp.surface.bind.interface" "operation_and_execution" "${SMOKE_ID}:bind-interface"; then
  INTERFACE_BINDING_ID="$(json_find_key "$WORKDIR/acp_surface_bind_interface.json" bindingId)"
fi
if real_agent_e2e_enabled; then
  run_cap "acp.session.ingest_interface_message" "operation_and_execution" "${SMOKE_ID}:interface-message" 90
else
  record_skip "acp.session.ingest_interface_message" "sends real room mail; set CAP_ACP_E2E_REAL_AGENT=1"
fi

if run_cap "acp.publication.create.gateway_message" "operation_and_execution" "${SMOKE_ID}:gateway-message"; then
  DELIVERY_ACK_ID="$(json_find_key "$WORKDIR/acp_publication_create_gateway_message.json" deliveryRequestId)"
fi

run_cap "acp.effect.watch.gateway_deliveries" "none"

DELIVERY_FAIL_ID="$(seed_delivery "fail")"
DELIVERY_RETRY_ID="$(seed_delivery "retry")"
[ -z "$DELIVERY_ACK_ID" ] && DELIVERY_ACK_ID="$(seed_delivery "ack")"

if [ -z "$DELIVERY_ACK_ID" ]; then
  record_block "acp.effect.ack.gateway_delivery" "PRECONDITION-BLOCKED" "could not seed a gateway delivery request"
else
  run_cap "acp.effect.ack.gateway_delivery" "operation_and_execution" "${SMOKE_ID}:ack-delivery"
fi
if [ -z "$DELIVERY_FAIL_ID" ]; then
  record_block "acp.effect.fail.gateway_delivery" "PRECONDITION-BLOCKED" "could not seed a gateway delivery request"
else
  run_cap "acp.effect.fail.gateway_delivery" "operation_and_execution" "${SMOKE_ID}:fail-delivery"
fi
if [ -z "$DELIVERY_RETRY_ID" ]; then
  record_block "acp.effect.retry.gateway_delivery" "PRECONDITION-BLOCKED" "could not seed a gateway delivery request"
else
  RETRY_FAIL_INPUT="$WORKDIR/retry-fail.input.json"
  RETRY_FAIL_OUT="$WORKDIR/retry-fail.out.json"
  RETRY_FAIL_ERR="$WORKDIR/retry-fail.err"
  OLD_DELIVERY_FAIL_ID="$DELIVERY_FAIL_ID"
  DELIVERY_FAIL_ID="$DELIVERY_RETRY_ID"
  write_input "acp.effect.fail.gateway_delivery" "$RETRY_FAIL_INPUT"
  DELIVERY_FAIL_ID="$OLD_DELIVERY_FAIL_ID"
  invoke_raw "acp.effect.fail.gateway_delivery" "$RETRY_FAIL_INPUT" "${SMOKE_ID}:fail-before-retry" "$RETRY_FAIL_OUT" "$RETRY_FAIL_ERR" 45
  if [ "$(json_get "$RETRY_FAIL_OUT" status)" = "succeeded" ]; then
    run_cap "acp.effect.retry.gateway_delivery" "operation_and_execution" "${SMOKE_ID}:retry-delivery"
  else
    record_block "acp.effect.retry.gateway_delivery" "PRECONDITION-BLOCKED" "could not mark seeded delivery failed before retry ($(json_get "$RETRY_FAIL_OUT" error.message))"
  fi
fi

echo "== negative error-class mapping =="
NEG_IN="$WORKDIR/negative-delivery.json"
echo '{"deliveryRequestId":"cap-acp-missing-delivery"}' >"$NEG_IN"
NEG_OUT="$WORKDIR/negative-delivery.out.json"
NEG_ERR="$WORKDIR/negative-delivery.err"
invoke_raw "acp.effect.ack.gateway_delivery" "$NEG_IN" "${SMOKE_ID}:negative-404" "$NEG_OUT" "$NEG_ERR" 30
NEG_CLASS="$(json_get "$NEG_OUT" error.class)"
if [ "$NEG_CLASS" = "resource_not_found" ]; then
  record_pass "negative.acp.effect.ack.gateway_delivery.404" "404 mapped to resource_not_found"
else
  record_fail "negative.acp.effect.ack.gateway_delivery.404" "expected resource_not_found, got class=${NEG_CLASS:-missing} body=$(tr '\n' ' ' <"$NEG_OUT" 2>/dev/null)"
fi

echo
echo "=== ACP CAP E2E: ${PASS} pass / ${FAIL} fail / ${BLOCK} blocked / ${SKIP} skipped ==="
printf '%s\n' "${DETAILS[@]}"

if [ "${#MANIFEST_DEFECTS[@]}" -gt 0 ]; then
  echo
  echo "=== MANIFEST DEFECTS / UNEXPLAINED FAILURES ==="
  printf '%s\n' "${MANIFEST_DEFECTS[@]}"
fi

[ "$FAIL" -eq 0 ]
