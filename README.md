# Runway

Runway runs flight-delay markets on Aleo for Louis Armstrong New Orleans International Airport (MSY). Every arrival and departure on the free MSY flight-status feed (`flymsy.com`) can have markets, each a yes-or-no question: will it be late by 30 minutes or more, will the bags of an arrival come out on a given carousel, and will a departure change gates before it leaves. You trade in testnet USDCx from your own wallet (fees are paid in Aleo credits). A verifier key signs what the feed reported, and the contract computes each outcome on-chain.

Prices come from a constant-product pool that anyone can fund. A trade takes two wallet approvals, like Shield Swap: the swap, then the claim that delivers private shares or USDCx. Amounts are public; who holds them is not. `docs/03-amm-markets.md` has the details.

The page also shows a live radar of [adsb.fi](https://adsb.fi/) aircraft within 125 nautical miles of MSY. Aircraft flying a flight with an open market are coloured, and clicking one opens its market. The basemap uses Natural Earth and U.S. Census boundaries via [World Atlas](https://github.com/topojson/world-atlas) and [U.S. Atlas](https://github.com/topojson/us-atlas).

## Run it on testnet

Two programs are deployed on testnet (see `contracts/DEPLOY.md`): `flight_markets.aleo` holds the verifier's signed flights and results, and `flight_markets_usdcx.aleo` holds the markets, paid in testnet USDCx, which settle on them. One script runs the publisher, which also serves the page, and the market maker:

```sh
scripts/run-testnet.sh             # Ctrl-C stops both
scripts/run-testnet.sh --no-maker  # publisher only
scripts/run-testnet.sh --watch     # read-only mirror, no keys needed
```

The first run creates `publisher/.env` from `.env.example`. Set:

- `VERIFIER_PRIVATE_KEY`: the key of the verifier the program was initialised with. The script checks it against the chain before it starts the maker.
- `MAKER_PRIVATE_KEY`: an account with public testnet USDCx (liquidity) and public credits (fees). Leave it empty to run without the maker.

Then open <http://127.0.0.1:4180/> and connect Shield or Leo Wallet on testnet. Logs go to `.run/`.

The script re-enters `nix-shell` if `leo` isn't on your PATH. It never deletes `publisher/publisher.db` (flights and signed results) or `.maker-state.json` (the liquidity the maker has to withdraw later).

By default the maker keeps up to 8 markets open on flights of the airlines that fly most into MSY (Southwest, American, United, Delta and Breeze), with 5 USDCx each (`MAKER_MAX_OPEN`, `MAKER_AIRLINES`, `MAKER_LIQUIDITY` in `.env`), and waits when its public USDCx runs short. It takes the liquidity back to its public balance once a market settles.

To see and trade the same markets from another machine, use `--watch` (or run the publisher with no `VERIFIER_PRIVATE_KEY`). The publisher then starts as a read-only mirror: it reads the feed and the on-chain markets and signs nothing. Registering and resolving flights stay with the one publisher that holds the verifier key, and so does opening new markets. Anyone can trade, and add liquidity to an existing market.

## Play on a local devnode

`scripts/play-devnode.sh` starts a `leo devnode`, deploys the contract, and runs the publisher, the maker and a dev wallet. The dev wallet signs every request with a funded devnode key. Open <http://127.0.0.1:4181/?wallet=dev>. Demo flights stand in for the feed, and you control them from another terminal:

```sh
scripts/play-devnode.sh flights | delay UA202 20 | land DL101 40 | cancel AA303 | add DL707 90
```

Use `--live` to run against real MSY flights instead.

## Parts

| Part | Where |
|---|---|
| Specs and shared formats | `docs/` (start with `00-overview.md`; markets are in `03-amm-markets.md`) |
| Leo contract: registration, results and AMM markets | `contracts/flight_markets/`, deploy steps in `contracts/DEPLOY.md` |
| Publisher (Rust): polls the feed, signs, submits, settles, serves the page and a JSON API | `publisher/` (see its README) |
| Market maker: opens delay, carousel and gate-change markets on upcoming flights and seeds their pools | `maker/market-maker.mjs` |
| Page: board, ticket, positions and wallet bridge; radar | `runway-chain.js`, `chain.js`; `runway.js` |

## Development

Use Nix for the toolchain: `direnv allow` or `nix-shell`. That provides Rust, SQLite and Python, and fetches the prebuilt Leo 4.5 into `.tools/bin`.

```sh
(cd contracts/flight_markets && leo test)   # contract tests
(cd publisher && cargo test)                # unit and service tests, cross-checked against the leo CLI
node --test runway-chain-math.test.mjs maker/market-maker.test.mjs   # pricing mirror and maker logic
scripts/e2e-devnode.sh                      # full flow on a local leo devnode
```
