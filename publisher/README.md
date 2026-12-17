# Publisher service

This Rust service is the trusted verifier for `flight_markets.aleo` (`PROGRAM_ID`), and mirrors the markets of `flight_markets_usdcx.aleo` (`MARKET_PROGRAM_ID`), which settle on its flights. It:

1. **Polls** the MSY flight-status feed (`FEED_URL`, every 2 min) and mirrors every row into SQLite. This feeds the UI board, so viewers never hit the feed.
2. **Registers** flights on request (`POST /flights/register {canonical_id}`). It signs a `FlightRegistration` and submits `register_flight`. Calls are idempotent: one signature and one transaction per flight.
3. **Resolves** registered flights. When the feed shows `Arrived` / `Departed` / `Cancel…` / `Divert…`, it stores the exact feed bytes as evidence and signs a `FlightResult`. The result is **inserted before submission** (its primary key means a flight is never signed twice), then submitted with `resolve_flight` once `close_height` has passed. Retries resubmit the same payload.
4. **Auto-settles** open markets of `MARKET_PROGRAM_ID` once a result is on-chain (`settle_market` can be called by anyone; this is a convenience). The market mirror follows that program only, and starts over when it changes.
5. **Serves** the Runway UI, the JSON API, and a cached adsb.lol proxy.

Formats (`flight_key`, `evidence_hash`, struct layout, outcome rule) are defined in `docs/00-overview.md`. `docs/02-publisher-service-spec.md` is the original AeroAPI design. Its rationale still applies, but the data source and stack changed.

## Design notes

- **Signing** uses `snarkvm-console`: `PrivateKey::sign(Value::from_str(plaintext).to_fields())`, which is exactly what `leo account sign -m` produces and what the contract's `signature::verify(sig, addr, struct)` checks. Tests cross-check in both directions against the `leo` CLI.
- **Transactions** run through `leo execute <program>::<fn> … --broadcast`, one at a time from a queue. The fee-payer key is passed in the environment, never in argv. A transaction counts as confirmed once the **mapping it writes** is visible (`flights`, `results`, market `state`). That keeps retries idempotent and avoids tracking rejected transactions.
- **Heights:** `close_height` and `deadline_height` are projected from the average block time of the last 100 blocks. Implausible measurements fall back to `FALLBACK_BLOCK_SECS`. On a devnode, set `BLOCK_SECS` to a fixed value.
- **Feed quirks:** times are America/Chicago local with no offset (DST handled). `actual_time` is an estimate until the remark is final. The feed is a rolling window of about 2 h back to 5 h ahead, so a final state must be seen while the row is still listed. A registered flight with no final state by `scheduled + DEADLINE_HOURS` is marked `gave_up`, and its markets can then be voided on-chain. Unknown remarks are logged once. Use `publisher record-feed` to collect samples and extend `FINAL_REMARKS` in `src/feed.rs`. Cancel and divert strings haven't been observed yet.

## Configuration

See `.env.example`. Every flag can also be passed on the command line (`cargo run -- serve --help`).

Without `VERIFIER_PRIVATE_KEY` the service runs as a **read-only mirror**: it polls the feed and mirrors the on-chain markets, so a second machine can show and trade the same markets. It never signs or submits anything, and `POST /flights/register` answers 403. Only one publisher, the one holding the verifier key, registers and resolves flights.

## Commands

```sh
cargo run -- serve                       # server + poller + resolver + tx queue
cargo run -- roundtrip                   # sign, then check with the contract's verify_only via `leo run`
cargo run -- record-feed --every-min 10  # save raw feed snapshots to tests/fixtures/recorded/
cargo run -- sign '{ a: 1u8 }'           # debug: sign an Aleo value with the verifier key
```

## API

| Route | Returns |
|---|---|
| `GET /api/flights?kind=A\|D` | board rows, each with status, delay, gate, baggage carousel (`bags`), the baseline gate, registration state, result and markets (with `kind` and `param`) |
| `GET /api/flights/:flight_key` | one flight |
| `GET /api/flights/:flight_key/evidence` | signed result, signature, and the raw feed snapshot it came from |
| `POST /flights/register` (also `/api/flights/register`) | `{canonical_id}` → 202 while registering, 200 once confirmed. Rate-limited per IP |
| `GET /api/markets`, `GET /api/markets/:id` | market mirror (`:id` reads through to the chain) |
| `GET /api/account/:address` | play balance and positions (position keys are derived like the contract's `BHP256::hash_to_field`) |
| `GET /api/config` | program id, network, verifier address, `read_only`, market kinds, trust statement |
| `GET /api/arrivals` | adsb.lol aircraft around MSY, cached 3 min |
| `GET /health` | chain height, last feed poll |

## Tests

`cargo test` runs offline (the `leo` cross-check tests are skipped if `leo` isn't on PATH). It covers:
- hash vectors
- Chicago time conversion, including DST edges
- remark classification
- parsing a recorded feed
- the resolution decision table
- idempotent registration and never-re-sign
- crash recovery resubmitting the same signature

`../scripts/e2e-devnode.sh` runs the whole flow against a local `leo devnode`.
