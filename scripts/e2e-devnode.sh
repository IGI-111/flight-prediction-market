#!/usr/bin/env bash
# End-to-end on a local `leo devnode`: deploy, run the publisher against a local fixture
# feed, register a flight, bet from two accounts, advance past close, flip the feed to
# "Arrived" (40 min late), and check the resolver + auto-settle + claim payouts.
#
# Run inside the nix shell from the repo root:  nix-shell --run scripts/e2e-devnode.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="${E2E_WORK:-$ROOT/.e2e}"; rm -rf "$WORK"; mkdir -p "$WORK"
ENDPOINT=http://127.0.0.1:3030
API=http://127.0.0.1:4199
FEED_PORT=8765
PROGRAM=flight_markets.aleo

# Devnode genesis key (funded; NEVER use outside a local devnode) and throwaway test keys.
DEV_PK=APrivateKey1zkp8CZNn3yeCseEtxuVPbDCwSyhGW6yZKUYKfgXmcpoGPWH
DEV_ADDR=aleo1rhgdu77hgyqd3xjj8ucu3jj9r2krwz6mnzyd80gncr5fxcwlh5rsvzp9px
VERIFIER_PK=APrivateKey1zkp6aZoQuQH3JYaJ4x69xy6e5aZGuRKHTUmcsccVucTaKuA
VERIFIER=aleo1txgqtngdpak0grxl359gt52ng73axuhm0kjsvdsz4mf55dh8rcrsrl7p33
BOB_PK=APrivateKey1zkp3a919ozvmNkYssPj9HEJ8MjUhH4Cgd4ueSdapEh7nfaJ
BOB=aleo1pq4p3a5xfqsr2ak8qp5m3e522g8mcry6gj72jut6qc0y0hmaz59qsk7e8z

pids=()
cleanup() { for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done; echo "logs in $WORK"; }
trap cleanup EXIT

step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
q() { curl -sf "$ENDPOINT/testnet/$1"; }
mapping() { q "program/$PROGRAM/mapping/$1/$2"; }
has_mapping() { local v; v=$(mapping "$1" "$2") && [ -n "$v" ] && [ "$v" != null ]; }
leo_exec() { # key function args...
  local key=$1; shift
  PRIVATE_KEY=$key leo execute "$@" --broadcast --devnet -y --endpoint "$ENDPOINT" --network testnet \
    --path "$ROOT/contracts/flight_markets" >>"$WORK/leo.log" 2>&1 || { tail -30 "$WORK/leo.log"; exit 1; }
}
wait_for() { # description, command...
  local what=$1; shift
  for _ in $(seq 1 120); do if "$@" >/dev/null 2>&1; then return 0; fi; sleep 2; done
  echo "timed out: $what"; exit 1
}
advance_to() { local h; h=$(q block/height/latest); [ "$1" -gt "$h" ] && leo devnode advance $(( $1 - h )) --private-key "$DEV_PK" >>"$WORK/leo.log" 2>&1 || true; }
local_time() { python3 -c "import sys;from datetime import datetime,timezone;from zoneinfo import ZoneInfo as Z;print(datetime.fromtimestamp(int(sys.argv[1]),Z('America/Chicago')).strftime(sys.argv[2]))" "$@"; }
write_feed() { # scheduled actual remarks
  cat >"$WORK/feed/flights" <<EOF
[{"id":"1","type1":"A","type2":"D","airline":"DL","flight_number":"999","city":"Atlanta","date":"$(local_time "$1" %Y-%m-%d)",
  "scheduled_time":"$(local_time "$1" '%Y-%m-%d %H:%M:%S')","actual_time":"$(local_time "$2" '%Y-%m-%d %H:%M:%S')",
  "gate":"C8","remarks":"$3","bags":"","updated_at":"$(local_time "$(date +%s)" '%Y-%m-%d %H:%M:%S')"}]
EOF
}

step "start devnode"
leo devnode start --private-key "$DEV_PK" --storage "$WORK/ledger" --clear-storage -v 1 >"$WORK/devnode.log" 2>&1 & pids+=($!)
wait_for "devnode" q block/height/latest

step "deploy + init"
( cd "$ROOT/contracts/flight_markets" && PRIVATE_KEY=$DEV_PK leo deploy --broadcast --devnet -y --skip-deploy-certificate \
    --endpoint "$ENDPOINT" --network testnet >>"$WORK/leo.log" 2>&1 ) || { tail -30 "$WORK/leo.log"; exit 1; }
leo_exec "$DEV_PK" init "$VERIFIER" "$DEV_ADDR"
mapping config 0u8 | grep -q "$VERIFIER"
leo_exec "$DEV_PK" credits.aleo::transfer_public "$BOB" 50000000u64

step "fixture feed + publisher"
mkdir -p "$WORK/feed"
SCHED=$(( ($(date +%s) / 60) * 60 + 2 * 3600 ))
write_feed "$SCHED" "$SCHED" "On Time"
python3 -m http.server "$FEED_PORT" --bind 127.0.0.1 --directory "$WORK/feed" >"$WORK/feed.log" 2>&1 & pids+=($!)
( cd "$ROOT/publisher" && cargo build -q )
VERIFIER_PRIVATE_KEY=$VERIFIER_PK FEE_PAYER_PRIVATE_KEY=$DEV_PK ALEO_ENDPOINT=$ENDPOINT ALEO_DEVNET=true \
  PROGRAM_ID=$PROGRAM FEED_URL="http://127.0.0.1:$FEED_PORT/flights" FEED_POLL_SECS=30 BLOCK_SECS=60 BIND=127.0.0.1:4199 \
  DATABASE_URL="sqlite://$WORK/publisher.db" STATIC_DIR="$ROOT" RUST_LOG=info,publisher=debug \
  "$ROOT/publisher/target/debug/publisher" serve >"$WORK/publisher.log" 2>&1 & pids+=($!)
wait_for "publisher" curl -sf "$API/health"
CANON="MSY:A:DL999:$(local_time "$SCHED" %Y-%m-%d)"
wait_for "feed ingested" sh -c "curl -sf '$API/api/flights?kind=A' | jq -e '.[] | select(.canonical_id == \"$CANON\")'"

step "register $CANON"
KEY=$(curl -sf -X POST "$API/flights/register" -H 'content-type: application/json' -d "{\"canonical_id\":\"$CANON\"}" | jq -r .flight_key)
wait_for "registration confirmed" sh -c "curl -sf '$API/api/flights/$KEY' | jq -e '.reg_status == \"confirmed\"'"
CLOSE=$(curl -sf "$API/api/flights/$KEY" | jq -r .close_height)
echo "flight_key=$KEY close_height=$CLOSE height=$(q block/height/latest)"

step "markets + bets (dev YES 300, bob NO 700 on >=30; dev YES 100 only on >=60)"
leo_exec "$DEV_PK" faucet
leo_exec "$BOB_PK" faucet
leo_exec "$DEV_PK" create_market "${KEY}field" 30u32
leo_exec "$DEV_PK" create_market "${KEY}field" 60u32
leo_exec "$DEV_PK" place_bet 0u64 1u8 300u64
leo_exec "$BOB_PK" place_bet 0u64 2u8 700u64
leo_exec "$DEV_PK" place_bet 1u64 1u8 100u64
wait_for "markets indexed" sh -c "curl -sf '$API/api/markets' | jq -e 'length == 2'"
curl -sf "$API/api/account/$BOB" | jq -c .

step "advance past close, flip feed to Arrived +40 min"
advance_to $(( CLOSE + 1 ))
write_feed "$SCHED" $(( SCHED + 2400 )) "Arrived"
wait_for "result on-chain" has_mapping results "${KEY}field"
mapping results "${KEY}field"; echo
wait_for "market 0 settled" sh -c "curl -sf '$API/api/markets/0' | jq -e '.state != 0'"
wait_for "market 1 settled" sh -c "curl -sf '$API/api/markets/1' | jq -e '.state != 0'"
S0=$(curl -sf "$API/api/markets/0" | jq .state); S1=$(curl -sf "$API/api/markets/1" | jq .state)
echo "market 0 (>=30) state=$S0 (expect 1 = YES); market 1 (>=60) state=$S1 (expect 3 = VOID: one-sided)"
[ "$S0" = 1 ] && [ "$S1" = 3 ]

step "claims"
leo_exec "$DEV_PK" claim 0u64
leo_exec "$DEV_PK" claim 1u64
leo_exec "$BOB_PK" claim 0u64
DEV_BAL=$(mapping balances "$DEV_ADDR" | tr -d '"u64')
BOB_BAL=$(mapping balances "$BOB" | tr -d '"u64')
# dev: 1000 - 300 - 100 + (300 + floor(300*(700-14)/300)=986) + 100 refund + fee 14 (fee recipient) = 1700
echo "dev=$DEV_BAL (expect 1700) bob=$BOB_BAL (expect 300)"
[ "$DEV_BAL" = 1700 ] && [ "$BOB_BAL" = 300 ]
curl -sf "$API/api/flights/$KEY/evidence" | jq -e '.raw[0].remarks == "Arrived"' >/dev/null

step "double claim fails"
if PRIVATE_KEY=$DEV_PK leo execute claim 0u64 --broadcast --devnet -y --endpoint "$ENDPOINT" --network testnet \
     --path "$ROOT/contracts/flight_markets" >>"$WORK/leo.log" 2>&1 && [ "$(mapping balances "$DEV_ADDR" | tr -d '"u64')" != 1700 ]; then
  echo "double claim paid out!"; exit 1
fi
echo "balance unchanged: $(mapping balances "$DEV_ADDR")"

printf '\n\033[32mE2E OK\033[0m\n'
