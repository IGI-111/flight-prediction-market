// `flight_markets.aleo`: verifier-signed MSY flight registrations and results, plus STUB
// parimutuel YES/NO markets (docs/01-contract-spec.md) so the UI can bet on testnet.
// The full market contract is developed separately and replaces the stub logic; the
// signed structs must stay byte-identical to docs/00-overview.md §4.5.

const VERSION: u8 = 1u8;

const KIND_ARRIVAL: u8 = 1u8;
const KIND_DEPARTURE: u8 = 2u8;

const STATUS_COMPLETED: u8 = 1u8;
const STATUS_CANCELLED: u8 = 2u8;
const STATUS_DIVERTED: u8 = 3u8;

const SIDE_YES: u8 = 1u8;
const SIDE_NO: u8 = 2u8;

// market.state
const OPEN: u8 = 0u8;
const SETTLED_YES: u8 = 1u8;
const SETTLED_NO: u8 = 2u8;
const VOID: u8 = 3u8;

const FEE_BPS: u128 = 200u128;
const BPS_DENOM: u128 = 10000u128;
const FAUCET_AMOUNT: u64 = 1000u64;
const FAUCET_MAX_BALANCE: u64 = 10000u64;

// config keys
const CFG_VERIFIER: u8 = 0u8;
const CFG_ADMIN: u8 = 1u8;
const CFG_FEE_RECIPIENT: u8 = 2u8;

export struct FlightRegistration {
    version: u8,
    flight_key: field,
    kind: u8,
    scheduled_time: u64,
    close_height: u32,
    deadline_height: u32,
}

export struct FlightResult {
    version: u8,
    flight_key: field,
    status: u8,
    actual_time: u64,
    evidence_hash: field,
}

export struct Market {
    flight_key: field,
    threshold_minutes: u32,
    yes_pool: u64,
    no_pool: u64,
    state: u8,
    creator: address,
}

export struct MarketKey {
    flight_key: field,
    threshold_minutes: u32,
}

export struct PositionKey {
    market_id: u64,
    bettor: address,
}

export struct Position {
    yes_amount: u64,
    no_amount: u64,
    claimed: bool,
}

// Outcome rule (docs/00-overview.md §4.6). Returns true for YES.
fn outcome_yes(status: u8, scheduled_time: u64, actual_time: u64, threshold_minutes: u32) -> bool {
    let late: u64 = actual_time > scheduled_time ? actual_time - scheduled_time : 0u64;
    let completed_late: bool = status == STATUS_COMPLETED && late >= (threshold_minutes as u64) * 60u64;
    return status == STATUS_CANCELLED || status == STATUS_DIVERTED || completed_late;
}

// Winner payout: stake + floor(stake * (losing - fee) / winning_pool).
fn payout(stake: u64, winning_pool: u64, losing_pool: u64) -> u64 {
    let fee: u128 = (losing_pool as u128) * FEE_BPS / BPS_DENOM;
    let share: u128 = (stake as u128) * ((losing_pool as u128) - fee) / (winning_pool as u128);
    return stake + (share as u64);
}

fn fee_of(losing_pool: u64) -> u64 {
    return ((losing_pool as u128) * FEE_BPS / BPS_DENOM) as u64;
}

fn allowed_threshold(t: u32) -> bool {
    return t == 15u32 || t == 30u32 || t == 45u32 || t == 60u32 || t == 120u32 || t == 180u32;
}

program flight_markets.aleo {
    mapping config: u8 => address;
    mapping flights: field => FlightRegistration;
    mapping results: field => FlightResult;
    mapping balances: address => u64;
    mapping markets: u64 => Market;
    mapping market_count: u8 => u64;
    mapping market_key_used: field => bool;
    mapping positions: field => Position;

    // ---------------------------------------------------------------- admin

    // One-time setup: the caller becomes admin.
    fn init(public verifier: address, public fee_recipient: address) -> Final {
        let caller: address = std::ctx::caller();
        return final {
            assert(!config.contains(CFG_ADMIN));
            config.set(CFG_VERIFIER, verifier);
            config.set(CFG_ADMIN, caller);
            config.set(CFG_FEE_RECIPIENT, fee_recipient);
        };
    }

    fn set_verifier(public new_verifier: address) -> Final {
        let caller: address = std::ctx::caller();
        return final {
            assert_eq(caller, config.get(CFG_ADMIN));
            config.set(CFG_VERIFIER, new_verifier);
        };
    }

    // ------------------------------------------------------- verifier feed

    fn register_flight(public reg: FlightRegistration, sig: signature, public signer: address) -> Final {
        assert(signature::verify(sig, signer, reg));
        assert_eq(reg.version, VERSION);
        assert(reg.kind == KIND_ARRIVAL || reg.kind == KIND_DEPARTURE);
        return final {
            assert_eq(signer, config.get(CFG_VERIFIER));
            assert(!flights.contains(reg.flight_key));
            assert(reg.close_height > std::ctx::block_height());
            assert(reg.deadline_height > reg.close_height);
            flights.set(reg.flight_key, reg);
        };
    }

    fn resolve_flight(public res: FlightResult, sig: signature, public signer: address) -> Final {
        assert(signature::verify(sig, signer, res));
        assert_eq(res.version, VERSION);
        assert(res.status == STATUS_COMPLETED || res.status == STATUS_CANCELLED || res.status == STATUS_DIVERTED);
        assert_eq(res.status == STATUS_COMPLETED, res.actual_time > 0u64);
        return final {
            assert_eq(signer, config.get(CFG_VERIFIER));
            assert(flights.contains(res.flight_key));
            assert(!results.contains(res.flight_key));
            let reg: FlightRegistration = flights.get(res.flight_key);
            assert(std::ctx::block_height() >= reg.close_height);
            results.set(res.flight_key, res);
        };
    }

    // Signature round-trip check for the publisher service (no on-chain state).
    fn verify_only(reg: FlightRegistration, sig: signature, signer: address) {
        assert(signature::verify(sig, signer, reg));
    }

    // ------------------------------------------------------ stub markets

    fn faucet() -> Final {
        let caller: address = std::ctx::caller();
        return final {
            let b: u64 = balances.get_or_use(caller, 0u64);
            assert(b + FAUCET_AMOUNT <= FAUCET_MAX_BALANCE);
            balances.set(caller, b + FAUCET_AMOUNT);
        };
    }

    fn create_market(public flight_key: field, public threshold_minutes: u32) -> Final {
        let caller: address = std::ctx::caller();
        assert(allowed_threshold(threshold_minutes));
        let mk: field = BHP256::hash_to_field(MarketKey { flight_key, threshold_minutes });
        return final {
            let reg: FlightRegistration = flights.get(flight_key);
            assert(std::ctx::block_height() < reg.close_height);
            assert(!market_key_used.get_or_use(mk, false));
            market_key_used.set(mk, true);
            let id: u64 = market_count.get_or_use(0u8, 0u64);
            markets.set(id, Market {
                flight_key: flight_key,
                threshold_minutes: threshold_minutes,
                yes_pool: 0u64,
                no_pool: 0u64,
                state: OPEN,
                creator: caller,
            });
            market_count.set(0u8, id + 1u64);
        };
    }

    fn place_bet(public market_id: u64, public side: u8, public amount: u64) -> Final {
        let caller: address = std::ctx::caller();
        assert(side == SIDE_YES || side == SIDE_NO);
        assert(amount > 0u64);
        let pk: field = BHP256::hash_to_field(PositionKey { market_id, bettor: caller });
        return final {
            let m: Market = markets.get(market_id);
            assert_eq(m.state, OPEN);
            let reg: FlightRegistration = flights.get(m.flight_key);
            assert(std::ctx::block_height() < reg.close_height);

            let b: u64 = balances.get_or_use(caller, 0u64);
            assert(b >= amount);
            balances.set(caller, b - amount);

            let yes: bool = side == SIDE_YES;
            markets.set(market_id, Market {
                flight_key: m.flight_key,
                threshold_minutes: m.threshold_minutes,
                yes_pool: yes ? m.yes_pool + amount : m.yes_pool,
                no_pool: yes ? m.no_pool : m.no_pool + amount,
                state: OPEN,
                creator: m.creator,
            });

            let p: Position = positions.get_or_use(pk, Position { yes_amount: 0u64, no_amount: 0u64, claimed: false });
            positions.set(pk, Position {
                yes_amount: yes ? p.yes_amount + amount : p.yes_amount,
                no_amount: yes ? p.no_amount : p.no_amount + amount,
                claimed: false,
            });
        };
    }

    // Permissionless: computes the outcome from the stored signed result.
    fn settle_market(public market_id: u64) -> Final {
        return final {
            let m: Market = markets.get(market_id);
            assert_eq(m.state, OPEN);
            let res: FlightResult = results.get(m.flight_key);
            let reg: FlightRegistration = flights.get(m.flight_key);

            let yes: bool = outcome_yes(res.status, reg.scheduled_time, res.actual_time, m.threshold_minutes);
            let winning: u64 = yes ? m.yes_pool : m.no_pool;
            let losing: u64 = yes ? m.no_pool : m.yes_pool;
            let one_sided: bool = winning == 0u64 || losing == 0u64;
            let new_state: u8 = one_sided ? VOID : (yes ? SETTLED_YES : SETTLED_NO);

            markets.set(market_id, Market {
                flight_key: m.flight_key,
                threshold_minutes: m.threshold_minutes,
                yes_pool: m.yes_pool,
                no_pool: m.no_pool,
                state: new_state,
                creator: m.creator,
            });

            if !one_sided {
                let recipient: address = config.get(CFG_FEE_RECIPIENT);
                let fb: u64 = balances.get_or_use(recipient, 0u64);
                balances.set(recipient, fb + fee_of(losing));
            }
        };
    }

    // Permissionless: no result by the deadline -> refunds.
    fn void_market(public market_id: u64) -> Final {
        return final {
            let m: Market = markets.get(market_id);
            assert_eq(m.state, OPEN);
            assert(!results.contains(m.flight_key));
            let reg: FlightRegistration = flights.get(m.flight_key);
            assert(std::ctx::block_height() >= reg.deadline_height);
            markets.set(market_id, Market {
                flight_key: m.flight_key,
                threshold_minutes: m.threshold_minutes,
                yes_pool: m.yes_pool,
                no_pool: m.no_pool,
                state: VOID,
                creator: m.creator,
            });
        };
    }

    fn claim(public market_id: u64) -> Final {
        let caller: address = std::ctx::caller();
        let pk: field = BHP256::hash_to_field(PositionKey { market_id, bettor: caller });
        return final {
            let m: Market = markets.get(market_id);
            assert(m.state != OPEN);
            let p: Position = positions.get(pk);
            assert(!p.claimed);

            let won_yes: bool = m.state == SETTLED_YES;
            let stake: u64 = won_yes ? p.yes_amount : p.no_amount;
            let winning: u64 = won_yes ? m.yes_pool : m.no_pool;
            let losing: u64 = won_yes ? m.no_pool : m.yes_pool;
            // Guard against division by zero for losers in a settled market (winning pool is
            // never 0 once settled, but `payout` is evaluated eagerly on every branch).
            let safe_winning: u64 = winning == 0u64 ? 1u64 : winning;
            let settled_amount: u64 = stake == 0u64 ? 0u64 : payout(stake, safe_winning, losing);
            let amount: u64 = m.state == VOID ? p.yes_amount + p.no_amount : settled_amount;

            positions.set(pk, Position { yes_amount: p.yes_amount, no_amount: p.no_amount, claimed: true });
            let b: u64 = balances.get_or_use(caller, 0u64);
            balances.set(caller, b + amount);
        };
    }

    // Pure helper: the `positions` mapping key, so off-chain code can check its derivation.
    fn position_key(market_id: u64, bettor: address) -> field {
        return BHP256::hash_to_field(PositionKey { market_id: market_id, bettor: bettor });
    }

    // Pure helper exposed for unit tests of the payout maths (docs/01 §8 #14).
    fn quote_payout(stake: u64, winning_pool: u64, losing_pool: u64) -> u64 {
        return payout(stake, winning_pool, losing_pool);
    }

    @noupgrade
    constructor() {}
}
