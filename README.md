# Runway

Runway is a paper flight market for Louis Armstrong New Orleans International Airport (MSY). It covers Delta, United, and American arrivals. Choose an on-time outcome or trade the over or under on minutes early or late.

## Run locally

Install Node.js 22 or newer and run `node runway-server.mjs`. Open [Runway](http://127.0.0.1:4173/). Set `PORT` to use another port.

The **ADS-B live** radar uses [adsb.lol](https://adsb.lol/) positions within 125 nautical miles of MSY. Aircraft heading, altitude, and descent inform likely-arrival labels. The basemap uses Natural Earth and U.S. Census boundaries via [World Atlas](https://github.com/topojson/world-atlas) and [U.S. Atlas](https://github.com/topojson/us-atlas).

## Enable live markets

Set `FLIGHTAWARE_API_KEY` in the server environment and restart. The key stays on the server. **Live flights** uses [FlightAware AeroAPI](https://www.flightaware.com/commercial/aeroapi/) runway schedules, ETAs, and reported touchdown times. The server polls every 60 seconds by default while the key is configured. Set `RUNWAY_MARKET_POLL_SECONDS` to a value of at least 30 to change the interval. AeroAPI requests may incur provider charges.

Runway prices contracts from the current runway ETA relative to the scheduled touchdown time. A flight's scheduled touchdown is fixed when the market first appears. Trading closes three minutes before the earliest observed ETA and pauses when the feed is unavailable. Touchdown settles against the fixed schedule in milliseconds. On time includes arrivals within five minutes early or late. Under includes the line itself. Cancelled or diverted flights refund paper positions.

The server stores flight outcomes in `.runway-market-state.json` for 30 days. Set `RUNWAY_MARKET_STATE` to use another writable path. Browser storage holds paper trades and the theme preference. **Demo flights** remains available without a FlightAware key. A fresh demo schedule opens as the last flight in the current set settles. Existing positions keep their original flight and settlement time.

## Combined markets

Use the **Bundles** or **Parlays** tab on the flight board to open the matching ticket. **Airline bundle** includes every eligible MSY arrival for the selected airline from the current Demo or Live board. Choose one outcome to apply to every flight. **Parlay** lets you add your chosen outcome for each of two or more flights, including flights from different airlines. Select a flight and outcome in the single-flight ticket, then use **Add pick to parlay**.

Every leg must win for the paper contract to pay $1. A cancelled or diverted leg refunds the whole contract. Runway freezes the legs at purchase and estimates a combined quote by multiplying the individual leg probabilities, with a 1¢ minimum price. Flight delays can be correlated. Open positions show the updated bundle or parlay value and allow closing while a quote is available.

## Verification

Run `node --test runway-markets.test.mjs` to verify quote changes, settlement boundaries, feed outages, refunds, and persistence using provider-shaped fixtures.

## On-chain markets (Aleo testnet, in progress)

A separate track settles play-money markets on **Aleo testnet**. It uses the free MSY flight-status feed (`flymsy.com`) and covers both arrivals and departures. A verifier key signs what the board reported, and the contract computes each outcome on-chain. The UI above isn't wired to it yet. `chain.js` has the Shield/Leo wallet bridge for that integration.

| Part | Where |
|---|---|
| Specs and shared formats | `docs/` (start with `00-overview.md`) |
| Leo contract: registration, results and stub parimutuel markets | `contracts/flight_markets/`, deploy steps in `contracts/DEPLOY.md` |
| Publisher service (Rust): polls the feed, signs, submits, settles, serves a JSON API | `publisher/` (see its README) |

Use Nix for the toolchain: `direnv allow` or `nix-shell`. That provides Rust, SQLite and Python, and fetches the prebuilt Leo 4.5 into `.tools/bin`.

```sh
cd publisher && cp .env.example .env   # set VERIFIER_PRIVATE_KEY
cargo run -- serve                     # API on http://127.0.0.1:4180/

(cd contracts/flight_markets && leo test)   # contract tests
(cd publisher && cargo test)                # unit + service tests, cross-checked against the leo CLI
scripts/e2e-devnode.sh                      # full flow on a local leo devnode
```
