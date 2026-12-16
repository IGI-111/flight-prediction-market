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

## On-chain markets (Aleo testnet)

The **On-chain** switch in the header trades real markets on **Aleo testnet**, paid in testnet credits. They use the free MSY flight-status feed (`flymsy.com`) and cover arrivals and departures. A verifier key signs what the board reported, and the contract computes each outcome on-chain.

Each flight has one market: late by 30 minutes or more, yes or no. Prices come from a constant-product pool that anyone can fund. A trade takes two wallet approvals, like Shield Swap: the swap, then the claim that delivers private shares or credits. Amounts are public; who holds them is not. `docs/03-amm-markets.md` has the details.

| Part | Where |
|---|---|
| Specs and shared formats | `docs/` (start with `00-overview.md`; markets are in `03-amm-markets.md`) |
| Leo contract: registration, results and AMM markets | `contracts/flight_markets/`, deploy steps in `contracts/DEPLOY.md` |
| Publisher service (Rust): polls the feed, signs, submits, settles, serves a JSON API | `publisher/` (see its README) |
| Market maker: opens a market per upcoming flight and seeds its pool | `maker/market-maker.mjs` |
| UI: board, ticket and positions of the On-chain mode | `runway-chain.js`, wallet bridge in `chain.js` |

Run the pieces side by side. The page reaches the publisher through the Runway server (`RUNWAY_PUBLISHER_URL`, default `http://127.0.0.1:4180`).

```sh
(cd publisher && cargo run -- serve)                       # verifier, feed, API
MAKER_PRIVATE_KEY=APrivateKey1... node maker/market-maker.mjs   # opens and seeds markets
node runway-server.mjs                                     # the page, then switch to On-chain
```

The maker needs an account with public credits. By default it keeps up to 8 markets open for Delta, United and American arrivals with 25 credits each (`MAKER_MAX_OPEN`, `MAKER_AIRLINES`, `MAKER_LIQUIDITY_CREDITS`), and takes the liquidity back once a market is settled.

To see and trade the same markets from another machine, run the publisher without keys. It then starts as a read-only mirror: it reads the feed and the on-chain markets of `flight_markets.aleo` on testnet, and signs nothing. Then run the page:

```sh
(cd publisher && cargo run -- serve)   # no .env needed: read-only mirror
node runway-server.mjs                 # open http://127.0.0.1:4173/?mode=chain and connect Shield
```

Registering and resolving flights stay with the one publisher that holds the verifier key, and so does opening new markets. Anyone can add liquidity to an existing market.

For a local devnode there is a stand-in wallet that signs with a devnode key: start `scripts/dev-wallet.mjs` and open `/?mode=chain&wallet=dev`.

Use Nix for the toolchain: `direnv allow` or `nix-shell`. That provides Rust, SQLite and Python, and fetches the prebuilt Leo 4.5 into `.tools/bin`.

```sh
cd publisher && cp .env.example .env   # set VERIFIER_PRIVATE_KEY
cargo run -- serve                     # API on http://127.0.0.1:4180/

(cd contracts/flight_markets && leo test)   # contract tests
(cd publisher && cargo test)                # unit + service tests, cross-checked against the leo CLI
node --test runway-chain-math.test.mjs maker/market-maker.test.mjs   # pricing mirror and maker logic
scripts/e2e-devnode.sh                      # full flow on a local leo devnode
```
