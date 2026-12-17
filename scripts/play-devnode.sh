#!/usr/bin/env bash
# A local playground for Runway: a `leo devnode` with the verifier feed (flight_markets.aleo),
# the USDCx markets (flight_markets_usdcx.aleo) and a stand-in for testnet USDCx
# (contracts/test_usdcx_stub) deployed, the publisher (which serves the Runway page), the
# market maker and the dev wallet, all left running so you can trade from the browser. Every
# trade is a real transaction on the devnode, signed by the dev wallet through `leo execute`.
#
# Run from the repo root inside the nix shell:
#   scripts/play-devnode.sh              # demo flights you control (see below)
#   scripts/play-devnode.sh --live       # real MSY arrivals from flymsy.com; settles in real time
# then open http://127.0.0.1:4181/?wallet=dev. Ctrl-C stops everything.
#
# Demo flights are a local feed. From a second terminal:
#   scripts/play-devnode.sh flights                  # list them with their market state
#   scripts/play-devnode.sh delay DL101 25           # estimate 25 min late (still trading)
#   scripts/play-devnode.sh land DL101 40            # arrive 40 min late and settle now
#   scripts/play-devnode.sh land UA202 -5            # arrive 5 min early
#   scripts/play-devnode.sh cancel AA303             # cancelled
#   scripts/play-devnode.sh add DL707 90             # a new flight 90 min from now
# `land` and `cancel` advance the chain past the flight's close height, so trading stops and
# the result goes on-chain right away instead of at the scheduled time. That moves the chain
# clock forward for every flight: markets that close earlier than this one close too.
#
# Each start wipes the previous ledger and state in .play/. The dev wallet keeps its records
# in memory, so restart the whole script rather than the wallet alone.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$ROOT/.play"
# Leo loads the first .env above its working directory and prints every value in it (a
# deploy key in the repo root would end up in the logs). Run it in $WORK, next to an empty one.
# `exec` keeps $! of a background `leo devnode start` pointing at leo itself.
leo() { (cd "$WORK" && exec leo "$@"); }
ENDPOINT=http://127.0.0.1:3030
API_PORT="${PLAY_API_PORT:-4181}"   # not 4190: fetch() refuses that port
API="http://127.0.0.1:$API_PORT"
FEED_PORT="${PLAY_FEED_PORT:-8766}"
BLOCK_SECS="${PLAY_BLOCK_SECS:-2}"
FEED_PROGRAM=flight_markets.aleo
PROGRAM=flight_markets_usdcx.aleo
TOKEN=test_usdcx_stablecoin.aleo

# Devnode genesis key (funded; NEVER use outside a local devnode) and throwaway test keys.
# The genesis account deploys and runs the maker, the verifier pays the publisher's fees and
# the player is the dev wallet in the browser.
DEV_PK=APrivateKey1zkp8CZNn3yeCseEtxuVPbDCwSyhGW6yZKUYKfgXmcpoGPWH
DEV_ADDR=aleo1rhgdu77hgyqd3xjj8ucu3jj9r2krwz6mnzyd80gncr5fxcwlh5rsvzp9px
VERIFIER_PK=APrivateKey1zkp6aZoQuQH3JYaJ4x69xy6e5aZGuRKHTUmcsccVucTaKuA
VERIFIER=aleo1txgqtngdpak0grxl359gt52ng73axuhm0kjsvdsz4mf55dh8rcrsrl7p33
PLAYER_PK=APrivateKey1zkp3a919ozvmNkYssPj9HEJ8MjUhH4Cgd4ueSdapEh7nfaJ
PLAYER=aleo1pq4p3a5xfqsr2ak8qp5m3e522g8mcry6gj72jut6qc0y0hmaz59qsk7e8z
PLAYER_PUBLIC=1000    # USDCx, and as many credits for fees

FEED="$WORK/feed/flights"

upper() { echo "$1" | tr a-z A-Z; }
step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
die() { echo "error: $*" >&2; exit 1; }
q() { curl -sf "$ENDPOINT/testnet/$1"; }
mapping() { q "program/$FEED_PROGRAM/mapping/$1/$2"; }
height() { q block/height/latest; }
wait_for() { # description, command...
  local what=$1; shift
  for _ in $(seq 1 150); do if "$@" >/dev/null 2>&1; then return 0; fi; sleep 2; done
  die "timed out: $what"
}
# The market program, built against the local feed program and the USDCx stand-in.
PROJECT="$WORK/markets"
leo_exec() { # key program::function args...
  local key=$1; shift
  PRIVATE_KEY=$key leo execute "$@" --broadcast --devnet -y --endpoint "$ENDPOINT" --network testnet \
    --path "$PROJECT" >>"$WORK/leo.log" 2>&1 || { tail -30 "$WORK/leo.log"; die "leo execute $1 failed"; }
}
# The devnode runs with manual block creation and every block comes from here, one caller at
# a time: two blocks made at once make the devnode reject a transaction ("not the direct
# successor of the latest block"). A block also takes in the pending transactions.
mine() { # blocks
  until mkdir "$WORK/mine.lock" 2>/dev/null; do sleep 0.2; done
  leo devnode advance "$1" --private-key "$DEV_PK" >/dev/null 2>&1 || true
  rmdir "$WORK/mine.lock"
}
advance_to() { local h; h=$(height); if [ "$1" -gt "$h" ]; then mine $(( $1 - h )); fi; }

# Edits the demo feed: one JSON array of rows shaped like flymsy.com's, times in Chicago local.
feed_edit() { # action args...
  python3 - "$FEED" "$@" <<'PY'
import json, os, sys, time
from datetime import datetime
from zoneinfo import ZoneInfo
path, action, *args = sys.argv[1:]
tz = ZoneInfo("America/Chicago")
local = lambda t: datetime.fromtimestamp(t, tz)
fmt = lambda t: local(t).strftime("%Y-%m-%d %H:%M:%S")
parse = lambda s: int(datetime.strptime(s, "%Y-%m-%d %H:%M:%S").replace(tzinfo=tz).timestamp())
rows = json.load(open(path)) if os.path.exists(path) else []
now = int(time.time())
cities = {"DL": "Atlanta", "UA": "Houston", "AA": "Dallas/Fort Worth"}

def add(code, minutes):
    sched = (now // 60 + int(minutes)) * 60
    rows[:] = [r for r in rows if r["airline"] + r["flight_number"] != code]
    rows.append({"id": str(len(rows) + 1), "type1": "A", "type2": "D", "airline": code[:2], "flight_number": code[2:],
                 "city": cities.get(code[:2], "Somewhere"), "date": local(sched).strftime("%Y-%m-%d"),
                 "scheduled_time": fmt(sched), "actual_time": fmt(sched), "gate": "C" + code[-1], "remarks": "On Time",
                 "bags": "", "updated_at": fmt(now)})

def find(code):
    for r in rows:
        if r["airline"] + r["flight_number"] == code.upper(): return r
    sys.exit(f"no demo flight {code}; try `flights`")

if action == "init":
    rows = []
    for code, minutes in [("DL101", 70), ("UA202", 85), ("AA303", 100), ("DL404", 120), ("UA505", 140), ("AA606", 170)]:
        add(code, minutes)
elif action == "add":
    add(args[0].upper(), args[1])
elif action in ("delay", "land"):
    r = find(args[0]); late = int(args[1])
    r["actual_time"] = fmt(parse(r["scheduled_time"]) + late * 60)
    r["remarks"] = "Arrived" if action == "land" else ("Delayed" if late > 0 else "On Time")
    r["updated_at"] = fmt(now)
elif action == "cancel":
    r = find(args[0]); r["remarks"] = "Cancelled"; r["updated_at"] = fmt(now)
elif action == "canonical":
    r = find(args[0]); print(f"MSY:A:{r['airline']}{r['flight_number']}:{r['date']}"); sys.exit()
tmp = path + ".tmp"
json.dump(rows, open(tmp, "w"), indent=1)
os.replace(tmp, path)
PY
}

require_running() { curl -sf "$API/health" >/dev/null || die "the playground is not running (start it with scripts/play-devnode.sh)"; }
require_demo() { [ -f "$FEED" ] || die "the playground runs on the live feed; demo controls need the default mode"; }

# Pushes a demo flight past its close height so the publisher resolves it now.
settle_now() { # code
  local canon key close
  canon=$(feed_edit canonical "$1")
  key=$(curl -sf "$API/api/flights?kind=A" | jq -r --arg c "$canon" '.[] | select(.canonical_id == $c) | .flight_key // empty')
  [ -n "$key" ] || { echo "the publisher has not seen $canon yet; it resolves once it does"; return; }
  close=$(curl -sf "$API/api/flights/$key" | jq -r '.close_height // empty')
  if [ -z "$close" ] || [ "$close" = null ]; then echo "$canon has no market (not registered); nothing to settle"; return; fi
  advance_to $(( close + 1 ))
  echo "advanced past close height $close; waiting for the result (feed poll every 15 s)..."
  if wait_for_quiet 60 has_result "$key"; then
    echo "result on-chain: $(mapping results "${key}field" | tr -d '\n ')"
    echo "the publisher settles the market next; the maker then takes its liquidity back"
  else
    echo "no result yet; check $WORK/publisher.log"
  fi
}
has_result() { local v; v=$(mapping results "${1}field") && [ -n "$v" ] && [ "$v" != null ]; }
wait_for_quiet() { local n=$1; shift; for _ in $(seq 1 "$n"); do "$@" >/dev/null 2>&1 && return 0; sleep 2; done; return 1; }

case "${1:-}" in
  flights)
    require_running
    curl -sf "$API/api/flights?kind=A" | jq -r '.[] | [.canonical_id, .status, (.delay_minutes // "-" | tostring),
      (.reg_status // "-"), ([.markets[] | "market \(.market_id // .id) state \(.state)"] | join(", "))] | @tsv' | column -t -s $'\t'
    echo "chain height $(height)"
    exit ;;
  add) require_running; require_demo; [ $# -eq 3 ] || die "usage: $0 add DL707 MINUTES_FROM_NOW"
    feed_edit add "$2" "$3"; echo "added $(upper "$2"); the maker opens a market for it if it is at least 50 min out"; exit ;;
  delay) require_running; require_demo; [ $# -eq 3 ] || die "usage: $0 delay FLIGHT MINUTES_LATE"
    feed_edit delay "$2" "$3"; echo "$(upper "$2") now estimated $3 min late"; exit ;;
  land) require_running; require_demo; [ $# -eq 3 ] || die "usage: $0 land FLIGHT MINUTES_LATE"
    feed_edit land "$2" "$3"; echo "$(upper "$2") arrived $3 min late"; settle_now "$2"; exit ;;
  cancel) require_running; require_demo; [ $# -eq 2 ] || die "usage: $0 cancel FLIGHT"
    feed_edit cancel "$2"; echo "$(upper "$2") cancelled"; settle_now "$2"; exit ;;
  ""|--live) ;;
  *) sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac

LIVE=false; [ "${1:-}" = --live ] && LIVE=true

for tool in leo cargo node jq python3 curl; do
  command -v "$tool" >/dev/null || die "$tool is not on PATH; run this inside nix-shell (or direnv)"
done
for port in 3030 "$API_PORT" 4174 $($LIVE || echo "$FEED_PORT"); do
  ! curl -s -o /dev/null "http://127.0.0.1:$port" || die "port $port is already in use (another playground or publisher?)"
done

rm -rf "$WORK"; mkdir -p "$WORK/feed"; : >"$WORK/.env"
pids=()
cleanup() { trap - EXIT INT TERM; for p in ${pids[@]+"${pids[@]}"}; do kill "$p" 2>/dev/null || true; done; wait 2>/dev/null; rmdir "$WORK/mine.lock" 2>/dev/null; echo; echo "stopped; logs in $WORK"; }
trap cleanup EXIT INT TERM

step "devnode"
leo devnode start --private-key "$DEV_PK" --storage "$WORK/ledger" --clear-storage -m -v 1 >"$WORK/devnode.log" 2>&1 & pids+=($!)
wait_for "devnode" height
# Consensus versions activate one per block; by height 30 the latest is live (the program needs V9+).
mine 30
# A block every BLOCK_SECS: the publisher turns flight times into heights at that pace.
( while sleep "$BLOCK_SECS"; do mine 1; done ) & pids+=($!)

step "deploy $TOKEN (stand-in), $FEED_PROGRAM and $PROGRAM; init (verifier $VERIFIER)"
mkdir -p "$PROJECT/src"
cp "$ROOT/contracts/flight_markets_usdcx/src/main.leo" "$PROJECT/src/"
cat >"$PROJECT/program.json" <<JSON
{ "program": "$PROGRAM", "version": "0.1.0", "description": "", "license": "MIT", "leo": "4.5.0",
  "dependencies": [
    { "name": "$FEED_PROGRAM", "location": "local", "path": "$ROOT/contracts/flight_markets", "edition": null },
    { "name": "$TOKEN", "location": "local", "path": "$ROOT/contracts/test_usdcx_stub", "edition": null }
  ], "dev_dependencies": null }
JSON
PRIVATE_KEY=$DEV_PK leo deploy --path "$PROJECT" --broadcast --devnet -y --skip-deploy-certificate \
    --endpoint "$ENDPOINT" --network testnet >>"$WORK/leo.log" 2>&1 || { tail -30 "$WORK/leo.log"; die "deploy failed"; }
leo_exec "$DEV_PK" "$FEED_PROGRAM::init" "$VERIFIER" "$DEV_ADDR"
mapping config 0u8 | grep -q "$VERIFIER" || die "init did not store the verifier"

step "fund the publisher's fee payer, the player and the maker"
leo_exec "$DEV_PK" credits.aleo::transfer_public "$VERIFIER" 100000000u64
leo_exec "$DEV_PK" credits.aleo::transfer_public "$PLAYER" "$(( PLAYER_PUBLIC * 1000000 ))u64"
leo_exec "$DEV_PK" "$TOKEN::mint_public" "$PLAYER" "$(( PLAYER_PUBLIC * 1000000 ))u128"
leo_exec "$DEV_PK" "$TOKEN::mint_public" "$DEV_ADDR" 1000000000u128

if $LIVE; then
  FEED_URL=https://flymsy.com/wp-json/flight-status/flights; POLL=120
else
  step "demo feed"
  feed_edit init
  python3 -m http.server "$FEED_PORT" --bind 127.0.0.1 --directory "$WORK/feed" >"$WORK/feed.log" 2>&1 & pids+=($!)
  FEED_URL="http://127.0.0.1:$FEED_PORT/flights"; POLL=15
fi

step "publisher on $API"
( cd "$ROOT/publisher" && cargo build -q )
VERIFIER_PRIVATE_KEY=$VERIFIER_PK FEE_PAYER_PRIVATE_KEY=$VERIFIER_PK ALEO_NETWORK=testnet ALEO_ENDPOINT=$ENDPOINT ALEO_DEVNET=true \
  PROGRAM_ID=$FEED_PROGRAM MARKET_PROGRAM_ID=$PROGRAM MARKET_TOKEN_PROGRAM=$TOKEN FEED_URL="$FEED_URL" FEED_POLL_SECS=$POLL BLOCK_SECS=$BLOCK_SECS BIND="127.0.0.1:$API_PORT" \
  DATABASE_URL="sqlite://$WORK/publisher.db" STATIC_DIR="$ROOT" AUTO_SETTLE=true RUST_LOG=info \
  "$ROOT/publisher/target/debug/publisher" serve >"$WORK/publisher.log" 2>&1 & pids+=($!)
wait_for "publisher" curl -sf "$API/health"

step "dev wallet for the player $PLAYER"
DEV_WALLET_PRIVATE_KEY=$PLAYER_PK DEV_WALLET_ADDRESS=$PLAYER ALEO_ENDPOINT=$ENDPOINT \
  node "$ROOT/scripts/dev-wallet.mjs" >"$WORK/wallet.log" 2>&1 & pids+=($!)
wait_for "dev wallet" curl -sf http://127.0.0.1:4174/address

step "market maker"
MAKER_PRIVATE_KEY=$DEV_PK PUBLISHER_URL=$API MAKER_STATE="$WORK/maker-state.json" MAKER_POLL_SECS=20 \
  node "$ROOT/maker/market-maker.mjs" >"$WORK/maker.log" 2>&1 & pids+=($!)

cat <<EOF

$(printf '\033[32m')Playground ready$(printf '\033[0m')   $API/?wallet=dev

  player   $PLAYER  ($PLAYER_PUBLIC USDCx and $PLAYER_PUBLIC credits, public; the dev wallet pays publicly)
  chain    $ENDPOINT, a block every ${BLOCK_SECS}s
  logs     $WORK/{devnode,leo,publisher,maker,wallet}.log

The maker opens and seeds a market per flight, one at a time:
  tail -f $WORK/maker.log
EOF
if $LIVE; then
  echo "Live MSY arrivals: markets resolve when the real flight lands."
else
  echo "Demo flights (from another terminal):"
  echo "  scripts/play-devnode.sh flights | delay DL101 25 | land DL101 40 | cancel AA303 | add DL707 90"
fi
echo "Ctrl-C stops everything."

# Exit (and clean up) when any piece dies.
# (A loop rather than `wait -n`, which macOS's bash 3.2 lacks.)
while :; do
  for p in "${pids[@]}"; do kill -0 "$p" 2>/dev/null || { echo "a process exited; check the logs in $WORK"; exit 1; }; done
  sleep 5
done
