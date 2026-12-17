#!/usr/bin/env bash
# End-to-end on a local `leo devnode`: deploy the verifier feed (flight_markets.aleo), the
# USDCx markets (flight_markets_usdcx.aleo) and a stand-in for testnet USDCx
# (contracts/test_usdcx_stub, deployed as test_usdcx_stablecoin.aleo), run the publisher
# against a local fixture feed, register flights, open AMM markets, add liquidity, trade from
# two accounts (public and private payment, swap then claim), flip the feed to "Arrived" (40
# min late, and a second flight 15 min early), and check the resolver, auto-settle, redemption
# and the liquidity exit, private and public. At the end every USDCx base unit the market
# program received must have been paid out again.
#
# Run from the repo root with Leo 4.5 on PATH (nix-shell, or .tools/bin):
#   nix-shell --run scripts/e2e-devnode.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="${E2E_WORK:-$ROOT/.e2e}"; rm -rf "$WORK"; mkdir -p "$WORK"; : >"$WORK/.env"
# Leo loads the first .env above its working directory and prints every value in it (a
# deploy key in the repo root would end up in the logs). Run it in $WORK, next to an empty one.
# `exec` keeps $! of a background `leo devnode start` pointing at leo itself.
leo() { (cd "$WORK" && exec leo "$@"); }
ENDPOINT=http://127.0.0.1:3030
API=http://127.0.0.1:4199
FEED_PORT=8765
FEED_PROGRAM=flight_markets.aleo
PROGRAM=flight_markets_usdcx.aleo
TOKEN=test_usdcx_stablecoin.aleo
# The freeze list of the stand-in is never checked; this is the real proof for an empty list.
ZEROS=$(printf '0field, %.0s' $(seq 1 15))0field
PROOF="[{ siblings: [$ZEROS], leaf_index: 1u32 }, { siblings: [$ZEROS], leaf_index: 1u32 }]"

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
feed_mapping() { q "program/$FEED_PROGRAM/mapping/$1/$2"; }
has_mapping() { local v; v=$(feed_mapping "$1" "$2") && [ -n "$v" ] && [ "$v" != null ]; }
usdcx() { local v; v=$(q "program/$TOKEN/mapping/balances/$1" | jq -r .); [ "$v" = null ] && v=0; echo "${v%u128}"; }
# The market program, built against the local feed program and the USDCx stand-in. Bare
# function names run in it; prefix the others (flight_markets.aleo::init).
PROJECT="$WORK/markets"
mkdir -p "$PROJECT/src"
cp "$ROOT/contracts/flight_markets_usdcx/src/main.leo" "$PROJECT/src/"
cat >"$PROJECT/program.json" <<JSON
{ "program": "$PROGRAM", "version": "0.1.0", "description": "", "license": "MIT", "leo": "4.5.0",
  "dependencies": [
    { "name": "$FEED_PROGRAM", "location": "local", "path": "$ROOT/contracts/flight_markets", "edition": null },
    { "name": "$TOKEN", "location": "local", "path": "$ROOT/contracts/test_usdcx_stub", "edition": null }
  ], "dev_dependencies": null }
JSON
leo_exec() { # key function args...
  local key=$1; shift
  PRIVATE_KEY=$key leo execute "$@" --broadcast --devnet -y --endpoint "$ENDPOINT" --network testnet \
    --path "$PROJECT" >>"$WORK/leo.log" 2>&1 || { tail -30 "$WORK/leo.log"; exit 1; }
}
# Like leo_exec, but prints the path of the JSON result (records are in `.outputs`).
leo_json() { # key function args...
  local key=$1 out; shift; out="$WORK/tx-$RANDOM$RANDOM.json"
  PRIVATE_KEY=$key leo execute "$@" --broadcast --devnet -y --endpoint "$ENDPOINT" --network testnet \
    --path "$PROJECT" --json-output="$out" >>"$WORK/leo.log" 2>&1 || { tail -30 "$WORK/leo.log"; exit 1; }
  echo "$out"
}
output() { jq -r ".outputs[$2]" "$1"; }                       # tx json, index -> plaintext
member() { tr -d '\n' | sed -E "s/.*[{ ,]$1: ([0-9]+)(u8|u16|u32|u64|u128|field).*/\1/"; }   # name -> number
market() { mapping markets "${1}u64" | jq -r .; }
swap_amount() { mapping swap_outputs "${1}field" | jq -r . | member amount; }
wait_for() { # description, command...
  local what=$1; shift
  for _ in $(seq 1 120); do if "$@" >/dev/null 2>&1; then return 0; fi; sleep 2; done
  echo "timed out: $what"; exit 1
}
advance_to() { local h; h=$(q block/height/latest); [ "$1" -gt "$h" ] && leo devnode advance $(( $1 - h )) --private-key "$DEV_PK" >>"$WORK/leo.log" 2>&1 || true; }
local_time() { python3 -c "import sys;from datetime import datetime,timezone;from zoneinfo import ZoneInfo as Z;print(datetime.fromtimestamp(int(sys.argv[1]),Z('America/Chicago')).strftime(sys.argv[2]))" "$@"; }
# DL999 and UA888 arrive, DL777 departs, all on the same schedule. UA888's bags come out on
# carousel 2. DEP_GATE / DEP_REMARKS / DEP_ACTUAL describe the departure (B5 until it moves).
write_feed() { # scheduled actual remarks [ua_actual ua_remarks]
  local ua_actual=${4:-$1} ua_remarks=${5:-On Time}
  local dep_gate=${DEP_GATE:-B5} dep_remarks=${DEP_REMARKS:-On Time} dep_actual=${DEP_ACTUAL:-$1}
  cat >"$WORK/feed/flights" <<EOF
[{"id":"1","type1":"A","type2":"D","airline":"DL","flight_number":"999","city":"Atlanta","date":"$(local_time "$1" %Y-%m-%d)",
  "scheduled_time":"$(local_time "$1" '%Y-%m-%d %H:%M:%S')","actual_time":"$(local_time "$2" '%Y-%m-%d %H:%M:%S')",
  "gate":"C8","remarks":"$3","bags":"","updated_at":"$(local_time "$(date +%s)" '%Y-%m-%d %H:%M:%S')"},
 {"id":"2","type1":"A","type2":"D","airline":"UA","flight_number":"888","city":"Houston-IAH","date":"$(local_time "$1" %Y-%m-%d)",
  "scheduled_time":"$(local_time "$1" '%Y-%m-%d %H:%M:%S')","actual_time":"$(local_time "$ua_actual" '%Y-%m-%d %H:%M:%S')",
  "gate":"C9","remarks":"$ua_remarks","bags":"2","updated_at":"$(local_time "$(date +%s)" '%Y-%m-%d %H:%M:%S')"},
 {"id":"3","type1":"D","type2":"D","airline":"DL","flight_number":"777","city":"Atlanta","date":"$(local_time "$1" %Y-%m-%d)",
  "scheduled_time":"$(local_time "$1" '%Y-%m-%d %H:%M:%S')","actual_time":"$(local_time "$dep_actual" '%Y-%m-%d %H:%M:%S')",
  "gate":"$dep_gate","remarks":"$dep_remarks","bags":"","updated_at":"$(local_time "$(date +%s)" '%Y-%m-%d %H:%M:%S')"}]
EOF
}

step "start devnode"
leo devnode start --private-key "$DEV_PK" --storage "$WORK/ledger" --clear-storage -v 1 >"$WORK/devnode.log" 2>&1 & pids+=($!)
wait_for "devnode" q block/height/latest

step "deploy the USDCx stand-in, the feed and the markets; init; mint USDCx"
PRIVATE_KEY=$DEV_PK leo deploy --path "$PROJECT" --broadcast --devnet -y --skip-deploy-certificate \
    --endpoint "$ENDPOINT" --network testnet >>"$WORK/leo.log" 2>&1 || { tail -30 "$WORK/leo.log"; exit 1; }
for p in "$TOKEN" "$FEED_PROGRAM" "$PROGRAM"; do q "program/$p" >/dev/null || { echo "$p not deployed"; exit 1; }; done
leo_exec "$DEV_PK" "$FEED_PROGRAM::init" "$VERIFIER" "$DEV_ADDR"
feed_mapping config 0u8 | grep -q "$VERIFIER"
mapping config 3u8 | grep -q "$DEV_ADDR"   # upgrade owner: the deployer
leo_exec "$DEV_PK" credits.aleo::transfer_public "$BOB" 50000000u64
leo_exec "$DEV_PK" "$TOKEN::mint_public" "$DEV_ADDR" 1000000000u128
leo_exec "$DEV_PK" "$TOKEN::mint_public" "$BOB" 50000000u128

step "fixture feed + publisher"
mkdir -p "$WORK/feed"
SCHED=$(( ($(date +%s) / 60) * 60 + 2 * 3600 ))
write_feed "$SCHED" "$SCHED" "On Time"
python3 -m http.server "$FEED_PORT" --bind 127.0.0.1 --directory "$WORK/feed" >"$WORK/feed.log" 2>&1 & pids+=($!)
( cd "$ROOT/publisher" && cargo build -q )
VERIFIER_PRIVATE_KEY=$VERIFIER_PK FEE_PAYER_PRIVATE_KEY=$DEV_PK ALEO_ENDPOINT=$ENDPOINT ALEO_DEVNET=true \
  PROGRAM_ID=$FEED_PROGRAM MARKET_PROGRAM_ID=$PROGRAM MARKET_TOKEN_PROGRAM=$TOKEN FEED_URL="http://127.0.0.1:$FEED_PORT/flights" FEED_POLL_SECS=30 BLOCK_SECS=60 BIND=127.0.0.1:4199 \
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
CANON2="MSY:A:UA888:$(local_time "$SCHED" %Y-%m-%d)"
KEY2=$(curl -sf -X POST "$API/flights/register" -H 'content-type: application/json' -d "{\"canonical_id\":\"$CANON2\"}" | jq -r .flight_key)
wait_for "second registration confirmed" sh -c "curl -sf '$API/api/flights/$KEY2' | jq -e '.reg_status == \"confirmed\"'"
CLOSE2=$(curl -sf "$API/api/flights/$KEY2" | jq -r .close_height)
CANON3="MSY:D:DL777:$(local_time "$SCHED" %Y-%m-%d)"
KEY3=$(curl -sf -X POST "$API/flights/register" -H 'content-type: application/json' -d "{\"canonical_id\":\"$CANON3\"}" | jq -r .flight_key)
wait_for "departure registration confirmed" sh -c "curl -sf '$API/api/flights/$KEY3' | jq -e '.reg_status == \"confirmed\"'"
# The publisher puts the gate it saw at registration on-chain: the baseline for gate markets.
wait_for "baseline gate on-chain" has_mapping baselines "${KEY3}field"
feed_mapping baselines "${KEY3}field" | grep -q 'gate: 2005u32'
CLOSE3=$(curl -sf "$API/api/flights/$KEY3" | jq -r .close_height)

step "markets + liquidity (dev opens >=30 at 50% with 100 USDCx; >=60 stays empty; UA888 >=30 gets 10 USDCx)"
leo_exec "$DEV_PK" create_market "${KEY}field" 30u32
leo_exec "$DEV_PK" create_market "${KEY}field" 60u32
leo_exec "$DEV_PK" create_market "${KEY2}field" 30u32
ADDED=$(leo_json "$DEV_PK" add_liquidity_public 7field 0u64 100000000u64 5000u16)
NFT=$(output "$ADDED" 0)
POSITION=$(echo "$NFT" | member position_id)
# The payment future names the program's address next to the payer's.
PROGRAM_ADDR=$(output "$ADDED" 1 | grep -oE 'aleo1[a-z0-9]{58}' | grep -v "$DEV_ADDR" | head -1)
[ "$(usdcx "$PROGRAM_ADDR")" = 100000000 ] || { echo "the program did not receive the 100 USDCx"; exit 1; }
NFT2=$(output "$(leo_json "$DEV_PK" add_liquidity_public 8field 2u64 10000000u64 5000u16)" 0)
POSITION2=$(echo "$NFT2" | member position_id)
# Market types: UA888's bags on carousel 2 (market 3), a gate change for DL777 (market 4).
leo_exec "$DEV_PK" create_typed_market "${KEY2}field" 2u8 2u32
leo_exec "$DEV_PK" create_typed_market "${KEY3}field" 3u8 0u32
NFT3=$(output "$(leo_json "$DEV_PK" add_liquidity_public 9field 3u64 10000000u64 5000u16)" 0)
POSITION3=$(echo "$NFT3" | member position_id)
NFT4=$(output "$(leo_json "$DEV_PK" add_liquidity_public 10field 4u64 10000000u64 5000u16)" 0)
POSITION4=$(echo "$NFT4" | member position_id)
wait_for "markets indexed" sh -c "curl -sf '$API/api/markets' | jq -e 'length == 5'"
curl -sf "$API/api/markets/3" | jq -e '.kind == 2 and .param == 2' >/dev/null
curl -sf "$API/api/markets/4" | jq -e '.kind == 3 and .param == 0' >/dev/null
market 0 | tr -d '\n'; echo

step "trades (bob buys YES from his public balance; dev buys NO with a private record)"
leo_exec "$BOB_PK" buy_public 11field 1field 0u64 1u8 10000000u64 0u64
BOB_YES=$(swap_amount 1)
echo "bob: 10 USDCx -> $BOB_YES YES shares (expect 18725318)"
[ "$BOB_YES" = 18725318 ]
BOB_SHARES=$(output "$(leo_json "$BOB_PK" claim_shares 11field 1field 0u64 1u8 "${BOB_YES}u64")" 0)
[ "$(mapping swap_outputs 1field)" = null ]

TOKEN_RECORD=$(output "$(leo_json "$DEV_PK" "$TOKEN::mint_private" "$DEV_ADDR" 20000000u128)" 0)
CHANGE=$(output "$(leo_json "$DEV_PK" buy "$TOKEN_RECORD" 12field 2field 0u64 2u8 5000000u64 0u64 "$PROOF")" 0)
[ "$(echo "$CHANGE" | member amount)" = 15000000 ] || { echo "wrong change: $CHANGE"; exit 1; }
DEV_NO=$(swap_amount 2)
DEV_SHARES=$(output "$(leo_json "$DEV_PK" claim_shares 12field 2field 0u64 2u8 "${DEV_NO}u64")" 0)
echo "dev: 5 USDCx (private record) -> $DEV_NO NO shares"

step "bob sells 5 YES shares back, then claims the USDCx"
BOB_LEFT=$(output "$(leo_json "$BOB_PK" sell "$BOB_SHARES" 21field 3field 5000000u64 0u64)" 0)
SOLD=$(swap_amount 3)
CLAIMED=$(output "$(leo_json "$BOB_PK" claim_usdcx 21field 3field "${SOLD}u64")" 0)
[ "$(mapping swap_outputs 3field)" = null ]
[ "$(echo "$CLAIMED" | member amount)" = "$SOLD" ]
echo "bob: 5000000 YES shares -> $SOLD USDCx base units, as a private record"
# A claim with someone else's blinding factor must not go through.
leo_exec "$DEV_PK" buy_public 13field 4field 0u64 1u8 1000000u64 0u64
STOLEN=$(swap_amount 4)
PRIVATE_KEY=$BOB_PK leo execute claim_shares 13field 4field 0u64 1u8 "${STOLEN}u64" --broadcast --devnet -y --endpoint "$ENDPOINT" \
  --network testnet --path "$PROJECT" >>"$WORK/leo.log" 2>&1 || true
[ "$(mapping swap_outputs 4field)" != null ] || { echo "bob claimed dev's swap output!"; exit 1; }
DEV_YES=$(output "$(leo_json "$DEV_PK" claim_shares 13field 4field 0u64 1u8 "${STOLEN}u64")" 0)
market 0 | tr -d '\n'; echo

step "advance past close, flip feed: DL999 Arrived +40 min, UA888 Arrived 15 min early, DL777 Departed from B7"
MAXCLOSE=$CLOSE; for c in "$CLOSE2" "$CLOSE3"; do [ "$c" -gt "$MAXCLOSE" ] && MAXCLOSE=$c; done
advance_to $(( MAXCLOSE + 1 ))
DEP_GATE=B7 DEP_REMARKS=Departed DEP_ACTUAL=$(( SCHED + 300 )) write_feed "$SCHED" $(( SCHED + 2400 )) "Arrived" $(( SCHED - 900 )) "Arrived"
wait_for "result on-chain" has_mapping results "${KEY}field"
feed_mapping results "${KEY}field"; echo
wait_for "market 0 settled" sh -c "curl -sf '$API/api/markets/0' | jq -e '.state != 0'"
wait_for "market 1 settled" sh -c "curl -sf '$API/api/markets/1' | jq -e '.state != 0'"
S0=$(curl -sf "$API/api/markets/0" | jq .state); S1=$(curl -sf "$API/api/markets/1" | jq .state)
echo "market 0 (>=30) state=$S0 (expect 1 = YES); market 1 (>=60) state=$S1 (expect 2 = NO)"
[ "$S0" = 1 ] && [ "$S1" = 2 ]
# An early arrival must settle too (actual < scheduled once underflowed in settle_market).
wait_for "market 2 settled" sh -c "curl -sf '$API/api/markets/2' | jq -e '.state != 0'"
S2=$(curl -sf "$API/api/markets/2" | jq .state)
echo "market 2 (UA888 15 min early) state=$S2 (expect 2 = NO)"
[ "$S2" = 2 ]
wait_for "market 3 settled" sh -c "curl -sf '$API/api/markets/3' | jq -e '.state != 0'"
wait_for "market 4 settled" sh -c "curl -sf '$API/api/markets/4' | jq -e '.state != 0'"
S3=$(curl -sf "$API/api/markets/3" | jq .state); S4=$(curl -sf "$API/api/markets/4" | jq .state)
feed_mapping details "${KEY3}field"; echo
echo "market 3 (UA888 bags on carousel 2) state=$S3 (expect 1 = YES); market 4 (DL777 gate B5 -> B7) state=$S4 (expect 1 = YES)"
[ "$S3" = 1 ] && [ "$S4" = 1 ]

step "trading is closed once the result is on-chain"
PRIVATE_KEY=$BOB_PK leo execute buy_public 31field 9field 0u64 1u8 1000000u64 0u64 --broadcast --devnet -y --endpoint "$ENDPOINT" \
  --network testnet --path "$PROJECT" >>"$WORK/leo.log" 2>&1 || true
[ "$(mapping swap_outputs 9field)" = null ] || { echo "a buy went through after the result!"; exit 1; }

step "redeem (YES won: one base unit per share), privately and to a public balance"
BOB_REMAINING=$(echo "$BOB_LEFT" | member amount)
PAID=$(output "$(leo_json "$BOB_PK" redeem "$BOB_LEFT" "${BOB_REMAINING}u64")" 0 | member amount)
echo "bob redeemed $BOB_REMAINING shares for a private record of $PAID USDCx base units"
[ "$PAID" = "$BOB_REMAINING" ]
DEV_BEFORE=$(usdcx "$DEV_ADDR")
leo_json "$DEV_PK" redeem_public "$DEV_YES" "${STOLEN}u64" >/dev/null
[ "$(usdcx "$DEV_ADDR")" = $(( DEV_BEFORE + STOLEN )) ] || { echo "redeem_public did not pay dev's public balance"; exit 1; }
leo_json "$DEV_PK" redeem "$DEV_SHARES" 0u64 >/dev/null   # the losing side redeems for nothing

step "liquidity exit (pairs come back as USDCx: a private record, then public payouts)"
NFT=$(output "$(leo_json "$DEV_PK" remove_liquidity "$NFT" 100000000u64)" 0)
OWED=$(mapping positions "${POSITION}field" | jq -r .)
OWED_YES=$(echo "$OWED" | member owed_yes); OWED_NO=$(echo "$OWED" | member owed_no)
PAIRS=$(( OWED_YES < OWED_NO ? OWED_YES : OWED_NO ))
COLLECTED=$(leo_json "$DEV_PK" collect "$NFT" "$(( OWED_YES - PAIRS ))u64" "$(( OWED_NO - PAIRS ))u64" "${PAIRS}u64")
echo "position owed $OWED_YES YES / $OWED_NO NO -> $PAIRS USDCx base units back"
[ "$(output "$COLLECTED" 3 | member amount)" = "$PAIRS" ]
if [ "$OWED_YES" -gt "$PAIRS" ]; then leo_json "$DEV_PK" redeem "$(output "$COLLECTED" 1)" "$(( OWED_YES - PAIRS ))u64" >/dev/null; fi
# UA888's untraded 50% pool comes back as pairs only.
NFT2=$(output "$(leo_json "$DEV_PK" remove_liquidity "$NFT2" 10000000u64)" 0)
OWED2=$(mapping positions "${POSITION2}field" | jq -r .)
PAIRS2=$(echo "$OWED2" | member owed_no)
[ "$(echo "$OWED2" | member owed_yes)" = "$PAIRS2" ]
DEV_BEFORE=$(usdcx "$DEV_ADDR")
leo_json "$DEV_PK" collect_public "$NFT2" 0u64 0u64 "${PAIRS2}u64" >/dev/null
[ "$(usdcx "$DEV_ADDR")" = $(( DEV_BEFORE + PAIRS2 )) ] || { echo "collect_public did not pay dev's public balance"; exit 1; }
# The carousel and gate pools were never traded either.
lp_exit() { # nft position_id
  local nft owed pairs
  nft=$(output "$(leo_json "$DEV_PK" remove_liquidity "$1" 10000000u64)" 0)
  owed=$(mapping positions "${2}field" | jq -r .)
  pairs=$(echo "$owed" | member owed_no)
  [ "$(echo "$owed" | member owed_yes)" = "$pairs" ]
  leo_json "$DEV_PK" collect_public "$nft" 0u64 0u64 "${pairs}u64" >/dev/null
}
lp_exit "$NFT3" "$POSITION3"
lp_exit "$NFT4" "$POSITION4"

step "accounting: nothing is left in the market or in the program"
COLLATERAL=$(market 0 | member collateral)
BALANCE=$(usdcx "$PROGRAM_ADDR")
echo "market 0 collateral=$COLLATERAL program USDCx balance=$BALANCE (expect 0 and 0)"
[ "$COLLATERAL" = 0 ] && [ "$BALANCE" = 0 ]
curl -sf "$API/api/flights/$KEY/evidence" | jq -e '.raw[0].remarks == "Arrived"' >/dev/null

step "double redeem fails"
PRIVATE_KEY=$BOB_PK leo execute redeem "$BOB_LEFT" "${BOB_REMAINING}u64" --broadcast --devnet -y --endpoint "$ENDPOINT" \
  --network testnet --path "$PROJECT" >>"$WORK/leo.log" 2>&1 || true
[ "$(market 0 | member collateral)" = 0 ]

printf '\n\033[32mE2E OK\033[0m\n'
