# Spec: `flight_markets.aleo` (Leo program)

Read `00-overview.md` first. Struct definitions, enums and the outcome rule there are canonical.

> 2026-12-15: the betting parts of this spec describe the earlier stub and are replaced by `03-amm-markets.md`: `PositionKey` and `Position` (§4), the `balances` and `positions` mappings (§5), `faucet` (§6.3), `place_bet` (§6.6), `claim` (§6.10), the fee and the one-sided rule in `settle_market` (§6.8), and tests 4, 10, 13 and 14. Registration, results, the outcome rule, `create_market` and `void_market` still hold.
>
> 2026-12-15: `FlightRegistration`/`FlightResult` changed for the MSY feed (see `00` §4.5): `kind` + `scheduled_time` replace `scheduled_out`/`scheduled_in`, `actual_time` replaces `actual_arrival`, and `time_source` is gone. Leo 4 syntax: `fn … -> Final { return final { … }; }`, `std::ctx::caller()`, `std::ctx::block_height()`. A stub implementation of this spec lives in `contracts/flight_markets/` until the full contract replaces it.

## 1. Goals

- Play-money parimutuel YES/NO markets on flight arrival delay.
- All state in **public mappings** (no records/privacy for the hackathon).
- Flight registrations and results accepted **only** if signed by the current verifier.
- Outcome computed on-chain from signed times.
- Every market ends in exactly one of: settled YES, settled NO, or VOID (full refunds).

## 2. Toolchain notes for the implementer

- Use the **current stable Leo release** and its async syntax (`async transition` + `async function` finalize, `Future`s). Check syntax against the Leo docs for the installed version; do not copy older `finalize` block syntax from blog posts.
- Use `block.height` (u32) for all timing. Do not depend on block timestamps.
- `signature::verify(sig, signer, value)` is done in the **transition** (off-chain proof). The finalize step checks that `signer` equals the stored verifier.
- Amounts are `u64`. Do intermediate payout maths in `u128` to avoid overflow.
- Leo has no strings and no dynamic loops. Everything below is designed to avoid both.

## 3. Constants

```leo
const FEE_BPS: u128 = 200u128;          // 2% of the losing pool
const BPS_DENOM: u128 = 10000u128;
const FAUCET_AMOUNT: u64 = 1000u64;
const FAUCET_MAX_BALANCE: u64 = 10000u64;
const SIDE_YES: u8 = 1u8;
const SIDE_NO: u8 = 2u8;
const STATUS_LANDED: u8 = 1u8;
const STATUS_CANCELLED: u8 = 2u8;
const STATUS_DIVERTED: u8 = 3u8;
// market.state
const OPEN: u8 = 0u8;
const SETTLED_YES: u8 = 1u8;
const SETTLED_NO: u8 = 2u8;
const VOID: u8 = 3u8;
```

Allowed thresholds (minutes): 15, 30, 45, 60, 120, 180. Check this with an explicit OR chain in finalize.

## 4. Types

`FlightRegistration` and `FlightResult` exactly as in `00-overview.md` §4.5, plus:

```leo
struct Market {
    flight_key: field,
    threshold_minutes: u32,
    yes_pool: u64,
    no_pool: u64,
    state: u8,             // OPEN / SETTLED_YES / SETTLED_NO / VOID
    creator: address,
}

struct PositionKey {       // hashed to a field to key the positions mapping
    market_id: u64,
    bettor: address,       // `owner` is a reserved struct member name in Leo 4
}

struct Position {
    yes_amount: u64,
    no_amount: u64,
    claimed: bool,
}
```

## 5. Mappings

| Mapping | Key → Value | Notes |
|---|---|---|
| `config` | `u8 → address` | key `0u8` = verifier, key `1u8` = admin, key `2u8` = fee recipient |
| `balances` | `address → u64` | play-money balances |
| `flights` | `field → FlightRegistration` | write-once per `flight_key` |
| `results` | `field → FlightResult` | write-once per `flight_key` |
| `markets` | `u64 → Market` | |
| `market_count` | `u8 → u64` | key `0u8`; next market id |
| `market_key_used` | `field → bool` | `BHP256::hash_to_field(flight_key, threshold)`; prevents duplicate markets per flight/threshold |
| `positions` | `field → Position` | key = `BHP256::hash_to_field(PositionKey{...})` |

## 6. Transitions

All of them are `async transition` with a finalize function. "Assert" means the transaction fails.

### 6.1 `init(verifier: address, fee_recipient: address)`
- Finalize: assert `config[1]` is unset. Set `config[0] = verifier`, `config[1] = self.caller` (admin), `config[2] = fee_recipient`.

### 6.2 `set_verifier(new_verifier: address)`
- Finalize: assert caller == `config[1]`. Set `config[0]`.

### 6.3 `faucet()`
- Finalize: `b = balances.get_or_use(caller, 0)`; assert `b + FAUCET_AMOUNT <= FAUCET_MAX_BALANCE`; credit `FAUCET_AMOUNT`.

### 6.4 `register_flight(reg: FlightRegistration, sig: signature, signer: address)`
- Transition: assert `signature::verify(sig, signer, reg)`; assert `reg.version == 1u8`.
- Finalize:
  - assert `signer == config[0]`
  - assert `!flights.contains(reg.flight_key)` (write-once; a resubmission fails, and the service treats that as already done)
  - assert `reg.close_height > block.height`
  - assert `reg.deadline_height > reg.close_height`
  - assert `reg.scheduled_in > reg.scheduled_out`
  - store it.
- Callable by anyone who holds a valid signature. In practice the service submits it.

### 6.5 `create_market(flight_key: field, threshold_minutes: u32)`
- Finalize:
  - assert `flights.contains(flight_key)`; `reg = flights.get(flight_key)`
  - assert `block.height < reg.close_height`
  - assert threshold is in the allowed set
  - `mk = BHP256::hash_to_field(...)` of (flight_key, threshold); assert `!market_key_used.get_or_use(mk, false)`; set it to true
  - `id = market_count.get_or_use(0u8, 0u64)`; store `Market{..., yes_pool: 0, no_pool: 0, state: OPEN, creator: caller}`; `market_count[0] = id + 1`
- Return or emit `id`. The frontend can also read `market_count` before and after.

### 6.6 `place_bet(market_id: u64, side: u8, amount: u64)`
- Finalize:
  - assert `side == YES || side == NO`, `amount > 0`
  - `m = markets.get(market_id)`; assert `m.state == OPEN`
  - `reg = flights.get(m.flight_key)`; assert `block.height < reg.close_height`
  - debit `balances[caller]` (assert sufficient)
  - add to `m.yes_pool` or `m.no_pool`; write back
  - upsert `positions[hash(PositionKey{market_id, caller})]`, adding to the right side. A user may bet both sides; that's allowed and harmless.

### 6.7 `resolve_flight(res: FlightResult, sig: signature, signer: address)`
- Transition: assert `signature::verify(sig, signer, res)`; assert `res.version == 1u8`; assert `res.status` in {1,2,3}; assert `(res.status == LANDED) == (res.actual_arrival > 0)`; assert `(res.status == LANDED) == (res.time_source != 0)`.
- Finalize:
  - assert `signer == config[0]`
  - assert `flights.contains(res.flight_key)`
  - assert `!results.contains(res.flight_key)` (write-once: a result can never be changed)
  - assert `block.height >= flights.get(res.flight_key).close_height` (no resolving while betting is open)
  - store it.
- Markets are **not** touched here, so one call is O(1) however many markets exist.

### 6.8 `settle_market(market_id: u64)` (permissionless)
- Finalize:
  - `m` must be OPEN; `res = results.get(m.flight_key)` (fails if missing); `reg = flights.get(m.flight_key)`
  - compute the outcome per `00-overview.md` §4.6. **Guard the subtraction:** `late = res.actual_arrival > reg.scheduled_in ? res.actual_arrival - reg.scheduled_in : 0u64`; compare with `(threshold_minutes as u64) * 60u64`
  - if the winning pool is 0 **or** the losing pool is 0 → `state = VOID` (everyone gets their stake back)
  - else `state = SETTLED_YES / SETTLED_NO`; `fee = losing_pool * FEE_BPS / BPS_DENOM` (u128 maths); credit `fee` to `config[2]`

### 6.9 `void_market(market_id: u64)` (permissionless)
- Finalize: `m.state == OPEN`; assert `!results.contains(m.flight_key)`; assert `block.height >= flights.get(m.flight_key).deadline_height`; `state = VOID`.

### 6.10 `claim(market_id: u64)`
- Finalize:
  - `m.state` must be SETTLED_YES, SETTLED_NO or VOID
  - `p = positions.get(hash(PositionKey{market_id, caller}))`; assert `!p.claimed`
  - VOID: `payout = p.yes_amount + p.no_amount`
  - SETTLED: `w = winning side amount of p`; `W = winning pool`; `L = losing pool`; `fee = L*FEE_BPS/BPS_DENOM`;
    `payout = w + floor( w * (L - fee) / W )` (u128 maths, cast down to u64)
  - set `p.claimed = true`; credit `payout` to `balances[caller]` (may be 0 for a pure loser; still mark claimed)
- Integer-division dust stays in the program. That's acceptable.

## 7. Invariants (the tests must cover these)

1. Only the current verifier can write `flights` and `results`; each key is written at most once.
2. No bets at or after `close_height`.
3. No result accepted before `close_height`.
4. A market moves only from OPEN to exactly one terminal state.
5. `settle_market` fails without a result. `void_market` fails if a result exists or the deadline hasn't passed.
6. Early arrival never underflows; it counts as 0 minutes late.
7. Cancelled and diverted always mean YES.
8. One-sided markets resolve to VOID with full refunds.
9. Sum of payouts + fee ≤ total pool for every settled market.
10. Double claim fails.

## 8. Tests (minimum)

Use Leo's test framework or a local devnet script. Generate a throwaway verifier keypair for the tests.

| # | Scenario | Expect |
|---|---|---|
| 1 | register with a valid sig | stored |
| 2 | register signed by a non-verifier key | fail |
| 3 | register the same flight_key twice | 2nd fails |
| 4 | bet after close_height | fail |
| 5 | resolve before close_height | fail |
| 6 | LANDED 29 min late, threshold 30 | NO |
| 7 | LANDED exactly 30 min late, threshold 30 | YES (>=) |
| 8 | LANDED 10 min early | NO, no underflow |
| 9 | CANCELLED | YES |
| 10 | all bets on YES, outcome YES | VOID, refunds |
| 11 | 2 markets (15 and 60 min) on the same flight, one resolve | both settle correctly |
| 12 | deadline passes with no result | void works, refunds work |
| 13 | claim twice | 2nd fails |
| 14 | payout maths: YES 300 (A 100, B 200), NO 700, outcome YES, fee 2% | fee 14, A gets 100 + 228 = 328, B gets 200 + 457 = 657 (floor) |
| 15 | set_verifier by non-admin | fail |

## 9. Deliverables

- `flight_markets/` Leo project, building cleanly with `leo build`
- Test suite covering §8
- `DEPLOY.md`: deploy to Aleo testnet, call `init`, record the program id and verifier address
- A small `verify_only(reg: FlightRegistration, sig: signature, signer: address)` transition with no finalize, kept **only** for the service's signature round-trip test (remove it or leave it harmless)
