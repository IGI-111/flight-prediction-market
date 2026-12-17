#!/usr/bin/env bash
# Runs Runway on the network in publisher/.env (testnet by default): the publisher, which also
# serves the page, and the market maker. Markets live in flight_markets_usdcx.aleo and are paid
# in testnet USDCx; the flights and results they settle on come from flight_markets.aleo.
# Ctrl-C stops both.
#
#   scripts/run-testnet.sh              # publisher + maker
#   scripts/run-testnet.sh --no-maker   # publisher only (someone else runs the maker)
#   scripts/run-testnet.sh --watch      # a read-only mirror: no keys used, nothing signed
#
# --watch starts the publisher without keys, as a read-only mirror: it serves the page and
# mirrors every market on-chain, so you can trade the markets the publisher holding the
# verifier key opened. It cannot open markets or post results. A missing
# VERIFIER_PRIVATE_KEY means the same.
#
# Configuration is publisher/.env (copied from .env.example on first run):
#   VERIFIER_PRIVATE_KEY   must be the verifier the program was initialised with; empty = mirror
#   FEE_PAYER_PRIVATE_KEY  optional; pays the publisher's fees (defaults to the verifier)
#   MAKER_PRIVATE_KEY      the maker's account (public USDCx for liquidity, credits for fees); empty = no maker
#   MAKER_*                optional maker settings, see maker/market-maker.mjs
#
# State that outlives a run and is never deleted here: publisher/publisher.db (flights,
# signed results) and .maker-state.json (the liquidity the maker has to take back later).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="${RUNWAY_ENV:-$ROOT/publisher/.env}"   # RUNWAY_ENV: another config file
LOGS="$ROOT/.run"

die() { echo "error: $*" >&2; exit 1; }
say() { printf '\033[1m%s\033[0m\n' "$*"; }

MAKER=true
WATCH=false
for arg in "$@"; do
  case "$arg" in
    --no-maker) MAKER=false ;;
    --watch) WATCH=true; MAKER=false ;;
    -h|--help) sed -n '2,21p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option $arg (try --help)" ;;
  esac
done

# Leo comes from the nix shell; re-run inside it once if it is not on PATH.
if ! command -v leo >/dev/null && [ -z "${RUNWAY_IN_NIX:-}" ]; then
  command -v nix-shell >/dev/null || die "leo is not on PATH and nix-shell is not installed"
  say "Entering nix-shell for leo, cargo and friends..."
  RUNWAY_IN_NIX=1 exec nix-shell "$ROOT/shell.nix" --run "$(printf '%q ' "$0" "$@")"
fi
for tool in cargo node leo curl jq; do command -v "$tool" >/dev/null || die "$tool is not on PATH"; done

# ---------------------------------------------------------------- configuration

if [ ! -f "$ENV_FILE" ] && ! $WATCH; then
  cp "$ROOT/publisher/.env.example" "$ENV_FILE"
  die "created $ENV_FILE from .env.example: set VERIFIER_PRIVATE_KEY and MAKER_PRIVATE_KEY in it, then run this again (or use --watch)"
fi
# A maker key exported in the shell wins over an empty one in .env.
SHELL_MAKER_KEY="${MAKER_PRIVATE_KEY:-}"
if [ -f "$ENV_FILE" ]; then set -a; . "$ENV_FILE"; set +a; fi
MAKER_PRIVATE_KEY="${MAKER_PRIVATE_KEY:-$SHELL_MAKER_KEY}"

if ! $WATCH && [ -z "${VERIFIER_PRIVATE_KEY:-}" ]; then
  echo "VERIFIER_PRIVATE_KEY is not set: running as a read-only mirror."
  WATCH=true; MAKER=false
fi
if $WATCH; then
  # Without keys the publisher is a read-only mirror: it never signs or submits.
  unset VERIFIER_PRIVATE_KEY FEE_PAYER_PRIVATE_KEY
  export AUTO_SETTLE=false
elif $MAKER && [ -z "${MAKER_PRIVATE_KEY:-}" ]; then
  echo "MAKER_PRIVATE_KEY is not set: running without the market maker."
  MAKER=false
fi
$MAKER || unset MAKER_PRIVATE_KEY

BIND="${BIND:-127.0.0.1:4180}"
URL="http://$BIND"
ALEO_ENDPOINT="${ALEO_ENDPOINT:-https://api.explorer.provable.com/v1}"
ALEO_NETWORK="${ALEO_NETWORK:-testnet}"
PROGRAM_ID="${PROGRAM_ID:-flight_markets.aleo}"
MARKET_PROGRAM_ID="${MARKET_PROGRAM_ID:-flight_markets_usdcx.aleo}"
! curl -s -o /dev/null "$URL/" || die "$URL is already in use (another publisher running?)"

# ---------------------------------------------------------------- processes

mkdir -p "$LOGS"
pids=(); names=()
stopping=false

teardown() {
  $stopping && return; stopping=true
  trap - EXIT INT TERM
  echo; say "Stopping..."
  # Maker first: it may be mid-transaction, and it saves its state after every step.
  # Each process and its children (the `leo execute` runs it started).
  local i
  for (( i=${#pids[@]}-1; i>=0; i-- )); do
    pkill -TERM -P "${pids[$i]}" 2>/dev/null || true
    kill -TERM "${pids[$i]}" 2>/dev/null || true
  done
  for _ in $(seq 1 20); do
    local alive=false
    for p in ${pids[@]+"${pids[@]}"}; do kill -0 "$p" 2>/dev/null && alive=true; done
    $alive || break
    sleep 0.5
  done
  for p in ${pids[@]+"${pids[@]}"}; do kill -KILL "$p" 2>/dev/null || true; done
  pkill -TERM -P $$ 2>/dev/null || true   # the log tails
  wait 2>/dev/null || true
  echo "Stopped. Logs are in $LOGS."
}
trap teardown EXIT
trap 'exit 130' INT TERM

start() { # name, command...
  local name=$1; shift
  : >"$LOGS/$name.log"
  "$@" >>"$LOGS/$name.log" 2>&1 &
  pids+=($!); names+=("$name")
}
# Mirrors a log to the terminal with a prefix, without colour codes.
follow() { # name
  tail -n +1 -F "$LOGS/$1.log" 2>/dev/null |
    awk -v p="[$1] " '{ gsub(/\033\[[0-9;]*m/, ""); print p $0; fflush() }' &
  pids+=($!); names+=("$1 log")
}

say "Building the publisher..."
(cd "$ROOT/publisher" && cargo build -q) || die "cargo build failed"

say "Starting the publisher on $URL (markets in $MARKET_PROGRAM_ID, flights from $PROGRAM_ID, on $ALEO_NETWORK)"
curl -sf -o /dev/null "$ALEO_ENDPOINT/$ALEO_NETWORK/program/$MARKET_PROGRAM_ID" ||
  die "$MARKET_PROGRAM_ID is not deployed on $ALEO_NETWORK ($ALEO_ENDPOINT)"
# Run from publisher/: DATABASE_URL and STATIC_DIR in .env are relative to it.
start publisher bash -c "cd '$ROOT/publisher' && exec ./target/debug/publisher serve"
for _ in $(seq 1 60); do curl -sf "$URL/health" >/dev/null && break; kill -0 "${pids[0]}" 2>/dev/null || break; sleep 1; done
curl -sf "$URL/health" >/dev/null || { tail -20 "$LOGS/publisher.log"; die "the publisher did not start"; }

# The contract only accepts what its configured verifier signed.
OURS=$(curl -sf "$URL/api/config" | jq -r .verifier)
ONCHAIN=$(curl -sf "$ALEO_ENDPOINT/$ALEO_NETWORK/program/$PROGRAM_ID/mapping/config/0u8" | tr -d '"\n ' || true)
if [ -z "$ONCHAIN" ] || [ "$ONCHAIN" = null ]; then
  die "could not read the verifier of $PROGRAM_ID from $ALEO_ENDPOINT (not deployed or not initialised?)"
elif $WATCH; then
  echo "Read-only mirror of $PROGRAM_ID (its verifier is $ONCHAIN). Opening markets is disabled."
elif [ "$OURS" != "$ONCHAIN" ]; then
  die "VERIFIER_PRIVATE_KEY is for $OURS, but $PROGRAM_ID expects $ONCHAIN (use --watch for a read-only mirror)"
else
  echo "Verifier $OURS matches the program."
fi

if $MAKER; then
  say "Starting the market maker"
  start maker env PUBLISHER_URL="$URL" node "$ROOT/maker/market-maker.mjs"
fi

echo
say "Runway is up: $URL/"
echo "Connect Shield or Leo Wallet on $ALEO_NETWORK. Logs: $LOGS/. Ctrl-C stops everything."
echo
follow publisher
$MAKER && follow maker

# Stop everything if the publisher or the maker exits. (A loop, since macOS's bash 3.2 has no `wait -n`.)
while :; do
  for i in "${!pids[@]}"; do
    case "${names[$i]}" in *" log") continue ;; esac
    if ! kill -0 "${pids[$i]}" 2>/dev/null; then
      echo; echo "The ${names[$i]} exited. Last lines of its log:"
      tail -15 "$LOGS/${names[$i]}.log" | sed 's/\x1b\[[0-9;]*m//g'
      exit 1
    fi
  done
  sleep 3
done
