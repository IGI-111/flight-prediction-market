# Spec: Publisher Service (backend)

> **Superseded (2026-12-15):** the publisher now uses the free MSY feed instead of AeroAPI and is written in Rust; see `publisher/README.md`. This document is kept for the original design rationale (idempotency, never re-sign, evidence, trust model), which still applies.

Read `00-overview.md` first. `flight_key`, `evidence_hash`, the time units, the enums and the signed structs are defined there and must match exactly.

## 1. Responsibilities

1. **Search** flights on FlightAware AeroAPI for the UI.
2. **Register** flights: fetch the schedule, sign a `FlightRegistration`, submit `register_flight` on Aleo testnet.
3. **Resolve** registered flights: poll AeroAPI after arrival, sign a `FlightResult`, submit `resolve_flight`, store the evidence.
4. **Serve** read APIs for the frontend, including a cached live-position proxy (adsb.fi), so viewers never cost AeroAPI calls.
5. **Protect the budget**: AeroAPI is billed per call. A bug must not run up a bill.

The service does **not** settle or claim markets. Those are permissionless contract calls made by users or the frontend. Optionally (§5.6) it can call `settle_market` as a convenience.

## 2. Stack

- Node 20+, TypeScript, Fastify (or Express)
- SQLite via Drizzle or Prisma (Postgres if preferred)
- `@provablehq/sdk` (Aleo SDK) for signing and submitting transactions. Check the current package name and APIs.
- A single process running both the HTTP server and the worker loop is fine for the hackathon.

## 3. Configuration (env)

| Var | Example | Notes |
|---|---|---|
| `AEROAPI_KEY` | — | Personal tier |
| `AEROAPI_BASE` | `https://aeroapi.flightaware.com/aeroapi` | |
| `AEROAPI_MAX_CALLS_PER_DAY` | `150` | hard stop; ~$0.75/day at $0.005 |
| `AEROAPI_RATE_PER_MIN` | `8` | Personal tier limit is 10 result sets/min; keep headroom |
| `VERIFIER_PRIVATE_KEY` | `APrivateKey1...` | signs registrations and results. **Never log it, never send it to the frontend.** Unset: read-only mirror that signs and submits nothing. |
| `FEE_PAYER_PRIVATE_KEY` | `APrivateKey1...` | pays testnet tx fees; may equal the verifier key for the hackathon, but separate is preferred |
| `ALEO_NETWORK` | `testnet` | |
| `ALEO_API` | Provable testnet API URL | for broadcasting and reading mappings |
| `PROGRAM_ID` | `flight_markets.aleo` | |
| `CLOSE_BUFFER_MIN` | `30` | betting closes at scheduled_out − 30 min |
| `DEADLINE_HOURS` | `48` | resolve deadline = scheduled_in + 48 h |
| `MIN_LEAD_MIN` | `90` | refuse registration if departure < now + 90 min |
| `ADSB_BASE` | `https://opendata.adsb.fi/api/v2` | live positions for the UI |
| `REGISTER_RATE_PER_IP_PER_HOUR` | `10` | stops strangers draining the AeroAPI budget |

## 4. Data model

```
flights
  flight_key        TEXT PK          -- decimal string of the field value
  fa_flight_id      TEXT UNIQUE
  ident             TEXT             -- as the user typed it, e.g. UA123
  ident_icao        TEXT             -- e.g. UAL123 (for the ADS-B lookup)
  origin, destination TEXT           -- airport codes for display
  scheduled_out     INTEGER          -- unix s
  scheduled_in      INTEGER
  close_height      INTEGER
  deadline_height   INTEGER
  reg_signature     TEXT
  reg_tx_id         TEXT NULL
  reg_status        TEXT             -- pending | submitted | confirmed | failed
  snapshot_json     TEXT             -- last AeroAPI flight object (for UI display)
  created_at        INTEGER

results
  flight_key        TEXT PK FK
  status            INTEGER          -- 1/2/3
  time_source       INTEGER          -- 0/1/2
  actual_arrival    INTEGER
  evidence_hash     TEXT             -- decimal field string
  evidence_sha256   TEXT             -- full hex digest
  evidence_raw      BLOB             -- exact response bytes
  signature         TEXT
  tx_id             TEXT NULL
  tx_status         TEXT
  signed_at         INTEGER

resolution_jobs
  flight_key        TEXT PK
  next_check_at     INTEGER
  attempts          INTEGER
  first_on_seen_at  INTEGER NULL     -- when actual_on first appeared without actual_in
  state             TEXT             -- waiting | done | gave_up

aeroapi_calls                        -- audit log + budget accounting
  id, at, endpoint, flight_key NULL, http_status, result_sets, purpose  -- search | register | resolve
```

**Hard rule:** `results.flight_key` is the primary key, so the service can **never sign two different results for the same flight**. If a row exists, re-submit the same signature; never re-sign.

## 5. Behaviour

### 5.1 AeroAPI client
- Header `x-apikey`. Always pass `max_pages=1`.
- Endpoint used: `GET /flights/{ident}`. `ident` may be a flight number (`UA123`, `UAL123`) or an `fa_flight_id`. No other endpoints are needed. **Do not use `/flights/search*`** (10× the price).
- Fields used (confirm the names against the AeroAPI v4 OpenAPI spec): `fa_flight_id`, `ident`, `ident_icao`, `ident_iata`, `origin.code_iata`/`code`, `destination.code_iata`/`code`, `scheduled_out`, `scheduled_in`, `estimated_out`, `estimated_in`, `actual_out`, `actual_off`, `actual_on`, `actual_in`, `cancelled`, `diverted`, `status`.
- A global token bucket enforces `AEROAPI_RATE_PER_MIN`. A daily counter (from `aeroapi_calls`) enforces `AEROAPI_MAX_CALLS_PER_DAY`. When the budget is exhausted: search and register return 503 `{error: "budget_exhausted"}`, and resolution jobs are postponed to the next UTC day. Resolution takes priority, so reserve 30% of the daily budget for `purpose=resolve`.
- On a 429, back off for the `Retry-After` time and don't count the call against the budget. Log every call.

### 5.2 Search: `GET /flights/search?ident=UA123`
- Calls `GET /flights/{ident}` (1 call). Cache by ident for 10 minutes.
- Returns the instances whose `scheduled_out ≥ now + MIN_LEAD_MIN`, each with `fa_flight_id`, the times, origin and destination, and `registered: bool` (plus `flight_key` if already registered).

### 5.3 Register: `POST /flights/register {fa_flight_id}`
1. If already in `flights` → return the existing row (idempotent, no AeroAPI call).
2. Use the cached search result if it's under 10 minutes old; otherwise `GET /flights/{fa_flight_id}`.
3. Validate: not cancelled, `scheduled_out ≥ now + MIN_LEAD_MIN`, `scheduled_in > scheduled_out`.
4. Compute `flight_key` (overview §4.1).
5. Convert times to heights with `height_for(t) = current_height + ceil((t - now) / avg_block_seconds)`, where `avg_block_seconds` is measured from the last ~100 blocks' timestamps and refreshed every 10 minutes:
   - `close_height = height_for(scheduled_out - CLOSE_BUFFER_MIN*60)`
   - `deadline_height = height_for(scheduled_in + DEADLINE_HOURS*3600)`
6. Build the `FlightRegistration` plaintext, sign it with `VERIFIER_PRIVATE_KEY`, insert the row, submit `register_flight(reg, sig, verifier_address)`, and track the tx until confirmed (retry broadcasting up to 3 times; a finalize failure caused by "already registered" counts as confirmed).
7. Create a `resolution_jobs` row with `next_check_at = scheduled_in + 20 min`.
8. Respond `{flight_key, close_height, deadline_height, reg_status}`.

### 5.4 Resolution worker (runs every 60 s)
Pick jobs where `state = waiting AND next_check_at <= now`, oldest first, within the rate and budget limits. For each one, call `GET /flights/{fa_flight_id}` and decide:

| AeroAPI says | Action |
|---|---|
| `cancelled == true` | FINAL: status 2, time_source 0, actual_arrival 0 |
| `diverted == true` | FINAL: status 3, time_source 0, actual_arrival 0 |
| `actual_in` present | FINAL: status 1, time_source 1 (GATE), actual_arrival = actual_in |
| `actual_on` present, `actual_in` missing | if `first_on_seen_at` is null, set it. If `now - first_on_seen_at ≥ 3 h` → FINAL: status 1, time_source 2 (RUNWAY), actual_arrival = actual_on. Else retry in 30 min. |
| nothing final yet | retry with backoff |

Backoff after a non-final check: +30 m, +1 h, +2 h, +4 h, +8 h, then every 8 h. **Max 8 attempts per flight.** After that, or once past the deadline height, set `state = gave_up`. The markets will be voided on-chain, which is the correct, safe outcome.

When FINAL:
1. `evidence_raw` = exact response bytes; `evidence_sha256`; `evidence_hash` (overview §4.2).
2. Build the `FlightResult`, sign it, **insert into `results` first** (the PK guard), then submit `resolve_flight`.
3. If the current height is still `< close_height` (an early-finishing flight shouldn't happen, but guard anyway), wait and submit once the height is reached.
4. Track the tx until confirmed. If it fails for reasons other than "already resolved", retry the **same signed payload** with backoff.
5. Set the job to `done`.

Expected cost per flight: 1 call at registration (often 0, served from the search cache) plus 1–3 at resolution.

### 5.5 Read APIs for the frontend
| Route | Returns | AeroAPI cost |
|---|---|---|
| `GET /flights/:flight_key` | flight row (display fields from `snapshot_json`), reg status, result if any | 0 |
| `GET /flights/:flight_key/evidence` | `{evidence_sha256, evidence_hash, raw}` (raw JSON as served by FlightAware) | 0 |
| `GET /flights/:flight_key/live` | proxy to `ADSB_BASE/callsign/{ident_icao}`, **cached 10 s per callsign**; returns `{lat, lon, alt, gs, track, on_ground, seen_at}` or `{available:false}`. Label it as live tracking, not settlement data. Add attribution: "Live positions: adsb.lol (ODbL)". | 0 |
| `GET /markets` / `GET /markets/:id` | read from the chain mappings (`markets`, `flights`, `results`) via the Aleo API, cached 15 s | 0 |
| `GET /health` | ok, current height, the day's AeroAPI calls/budget, worker lag | 0 |
| `GET /verifier` | verifier address, program id, a short trust-model statement | 0 |

The frontend never calls AeroAPI. The UI's "estimated delay" comes from cached `estimated_in` in `snapshot_json` (refreshed only by the resolution worker's own calls) and from live ADS-B. It must be labelled as provisional.

### 5.6 Optional: auto-settle
After `resolve_flight` confirms, read the market ids for that flight (scan `markets` from 0 to `market_count`, cached) and call `settle_market` for each OPEN one from the fee-payer account. It's nice for demos and safe because the call is permissionless.

## 6. Signing

### 6.1 What's signed
The Aleo plaintext of the Leo struct, for example:
```
{ version: 1u8, flight_key: 123...field, status: 1u8, time_source: 1u8, actual_arrival: 1734712345u64, evidence_hash: 456...field }
```
Field order and type suffixes must match the Leo struct exactly.

### 6.2 How
Use the Aleo SDK's API for signing a **plaintext value** with a private key (find the method that matches Leo's `signature::verify(sig, addr, value)` for struct values in the installed SDK version). **Do not** sign `JSON.stringify(...)` or UTF-8 bytes: Leo's verify will return false.

### 6.3 Round-trip test (blocking: do this first)
1. Build a `FlightRegistration` with dummy values and sign it in the service.
2. Execute the contract's `verify_only(reg, sig, signer)` transition on testnet (or locally via the SDK's program execution).
3. Assert success. Then mutate one field and assert failure.
Keep this as a CI test with a local or offline execution path if possible.

## 7. Security & ops

- Keys come only from env or a secrets manager; redact them in logs; `.env` goes in `.gitignore`.
- Rate-limit `POST /flights/register` per IP. Search is cached and rate-limited too.
- Never sign a result unless AeroAPI reports a final state as defined in §5.4.
- Set a spending cap in the FlightAware AeroAPI portal as well as `AEROAPI_MAX_CALLS_PER_DAY`.
- Structured logs: every AeroAPI call, signature (payload hash only) and tx id.

## 8. Tests

| # | Test |
|---|---|
| 1 | `flight_key` / `evidence_hash` derivation matches the fixed vectors (write 3 vectors in `test/vectors.json`) |
| 2 | ISO → unix conversion, including `Z` and `+00:00` |
| 3 | Decision table §5.4 with recorded AeroAPI fixtures: on time, late, early, cancelled, diverted, runway-only (gate never appears) |
| 4 | Backoff schedule and the 8-attempt cap |
| 5 | Budget guard: calls stop at the cap and resolution's reserved share works |
| 6 | Idempotency: register twice → one AeroAPI call and one tx; worker crash after insert and before submit → resubmits the same signature |
| 7 | Signature round-trip (§6.3) |
| 8 | Live proxy caches: 50 requests in 10 s → 1 upstream call |

Record AeroAPI fixtures once with the real key and commit them (they're small). Unit tests must not hit AeroAPI.

## 9. Deliverables

- `publisher/` service with a README (setup, env, run, deploy)
- A migrations script
- A test suite (§8) with fixtures
- `scripts/demo.ts`: registers a real upcoming flight end to end on testnet and prints the explorer links
