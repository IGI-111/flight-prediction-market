# Flight Delay Markets — Overview & Shared Formats

Hackathon project: binary prediction markets on whether a specific commercial flight **arrives or departs late at New Orleans (MSY)**, settled on **Aleo testnet** with **play money**. Flight data comes from the airport's free public flight-status feed (`https://flymsy.com/wp-json/flight-status/flights`) and is signed by a single **trusted verifier** key that we operate.

> Changed 2026-12-15: the data source moved from FlightAware AeroAPI to the MSY feed, departures were added, and the signed structs changed (§4.5). The publisher is written in Rust (`publisher/`); `02-publisher-service-spec.md` still describes the original AeroAPI design.
>
> Also 2026-12-15: the markets are now an AMM paid in Aleo credits, with private positions (`03-amm-markets.md`). Where this file or `01` describes play-money balances, parimutuel pools, `place_bet`, `claim`, a betting cutoff, or lists AMM pricing and private bets as non-goals, `03` is the current description. The trust model, the signed structs, the outcome rule and the publisher are unchanged.

Read this file first. It defines the pieces, the trust model, and the data formats that both the contract (`01-contract-spec.md`) and the publisher service (`02-publisher-service-spec.md`) must agree on byte for byte.

---

## 1. Components

| Component | What it does | Spec |
|---|---|---|
| `flight_markets.aleo` (Leo program) | Holds play-money balances, flight registrations, markets, bets, results and payouts. Verifies verifier signatures. | `01-contract-spec.md` |
| Publisher service (Rust, `publisher/`) | Polls the MSY feed, signs **registrations** and **results**, submits them on-chain, serves the UI, read APIs and a cached live-position proxy. | `publisher/README.md` (`02` is the original AeroAPI design) |
| Frontend (Runway UI, repo root) | Flight board → create market → bet → watch live → claim. Talks to the publisher API and the user's Aleo wallet. | — |

## 2. Trust model (state this in the demo)

- **One trusted verifier key** signs two kinds of message: a `FlightRegistration` (this flight exists, with this schedule) and a `FlightResult` (this is how it ended).
- The contract checks that signature and **computes the outcome itself** from the signed times, so the win rule is public and on-chain.
- Each result carries an `evidence_hash` (the SHA-256 of the raw MSY feed response it was read from). The service publishes that raw JSON so anyone can check the verifier against what the airport published. The verifier attests to what the feed said; it does not independently observe the flight.
- The verifier address sits in a mapping, so the key can be rotated. Later this can become N-of-M staked publishers or a source-signed feed without changing the market logic.

## 3. End-to-end flow

```
Publisher polls the MSY feed      -> every 2 min, upserts all rows (the UI board reads them; 0 extra calls per viewer)
User picks a flight on the board  -> POST /flights/register {canonical_id}   (publisher signs FlightRegistration,
                                                                             submits register_flight on-chain)
User creates market ">= 30 min"   -> wallet tx: create_market(flight_key, 30)
Users bet YES / NO                -> wallet tx: place_bet(market_id, side, amount)   until close_height
Feed shows Arrived / Departed /   -> publisher signs FlightResult from that feed snapshot,
  Cancelled / Diverted               submits resolve_flight on-chain, then settle_market for each open market
Anyone                            -> settle_market(market_id)   (computes the outcome from the stored result)
Winners                           -> claim(market_id)
No result by deadline_height      -> anyone: void_market(market_id) -> everyone refunded via claim
```

Results are stored **per flight**, not per market. One signed result settles every market on that flight, whatever its threshold.

## 4. Shared data formats (MUST match exactly)

### 4.1 `flight_key: field`

Derivation, done off-chain by the publisher only:

```
canonical_id = "MSY:{A|D}:{airline}{flight_number}:{date}"   // e.g. "MSY:A:DL1450:2026-12-15"
                                                             // A/D = feed type1, date = feed `date` (local)
digest       = SHA-256( UTF-8 bytes of canonical_id )
flight_key   = big-endian integer of digest[0..31]  (first 31 bytes, 248 bits)
```

31 bytes always fits under the Aleo field modulus. The contract treats `flight_key` as opaque. The publisher keeps `flight_key ↔ canonical_id` in its database and exposes it through the API.

### 4.2 `evidence_hash: field`

Same rule: the first 31 bytes, big-endian, of SHA-256 over the **exact raw bytes** of the feed HTTP response body used for the result.

### 4.3 Times

All on-chain times are **unix seconds (UTC) as `u64`**. The feed gives MSY local times (`America/Chicago`, no offset, `YYYY-MM-DD HH:MM:SS`); the publisher converts them. `0` means "not available".

### 4.4 Enums (`u8`)

| `kind` | Meaning |
|---|---|
| 1 | ARRIVAL at MSY (feed `type1 = A`) |
| 2 | DEPARTURE from MSY (feed `type1 = D`) |

| `status` | Meaning | Feed `remarks` |
|---|---|---|
| 1 | COMPLETED (actual time known) | `Arrived` / `Departed` |
| 2 | CANCELLED | `Cancel…` |
| 3 | DIVERTED | `Divert…` |

| `side` | Meaning |
|---|---|
| 1 | YES: the flight is "late" by the market's rule |
| 2 | NO |

### 4.5 Signed structs (Leo definitions are canonical)

```leo
struct FlightRegistration {
    version: u8,              // = 1
    flight_key: field,
    kind: u8,                 // 1 ARRIVAL, 2 DEPARTURE
    scheduled_time: u64,      // scheduled arrival (kind 1) or departure (kind 2), unix s
    close_height: u32,        // betting closes at this block height
    deadline_height: u32,     // if unresolved by this height, markets can be voided
}

struct FlightResult {
    version: u8,              // = 1
    flight_key: field,
    status: u8,               // 1 COMPLETED, 2 CANCELLED, 3 DIVERTED
    actual_time: u64,         // unix s; 0 unless status == 1
    evidence_hash: field,
}
```

The verifier signs the **Leo struct value** (an Aleo plaintext), **not** JSON and **not** UTF-8 bytes: `private_key.sign(Value::from_str("{ version: 1u8, ... }").to_fields())`, exactly what `leo account sign -m` does. A mismatch here is the most likely integration bug; the publisher tests cross-check it against `leo account sign/verify`.

### 4.6 Market outcome rule (the contract computes this)

```
late_by_seconds = (actual_time > scheduled_time) ? actual_time - scheduled_time : 0   // no underflow when early
outcome = YES if status == CANCELLED or status == DIVERTED
          YES if status == COMPLETED and late_by_seconds >= threshold_minutes * 60
          NO  otherwise
```

The rule is the same for arrivals and departures.

## 5. Defaults (change them in one place)

| Constant | Default | Where |
|---|---|---|
| Fee | 200 bps (2%) of the losing pool, paid to `config[2]` (fee recipient) | contract |
| Faucet amount | 1,000 units per call, max 10,000 balance | contract |
| Allowed thresholds | 15, 30, 45, 60, 120, 180 minutes | contract |
| Betting close | scheduled_time − 30 min, converted to a block height | service |
| Resolve deadline | scheduled_time + 24 h, converted to a block height | service |
| Min lead time to register | scheduled_time ≥ now + 45 min (the feed only looks ~5 h ahead) | service |
| Feed poll interval | 120 s (the feed is edge-cached for 10 min) | service |

## 6. Build order (suggested)

1. Contract with a test verifier key; local tests for every transition (`01` §8).
2. Signer round-trip: the service signs a struct and the contract accepts it on testnet (`02` §6.3). **Do this before anything else in the service.**
3. Feed client, registration endpoint, register on-chain.
4. Resolution worker, resolve on-chain, evidence endpoint.
5. Read APIs and the live-position proxy for the UI.

## 7. Non-goals

Real money, KYC or geofencing, AMM or order book pricing, private (record-based) bets, multiple verifiers, mainnet.
