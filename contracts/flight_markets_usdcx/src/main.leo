// `flight_markets_usdcx.aleo`: constant-product YES/NO markets on MSY flights, paid in
// testnet USDCx (`test_usdcx_stablecoin.aleo`, 6 decimals). One share pays one base unit
// (0.000001 USDCx) if its side wins.
//
// The flights, their results and the signed gate and carousel details come from the
// verifier feed in `flight_markets.aleo`, which this program only reads. Its markets work
// like the credits-paid markets of flight_markets.aleo (docs/03-amm-markets.md): same
// pricing, fee, mappings and function names, with USDCx instead of credits.
//
// Privacy model, the same as Shield Swap: amounts, market and side are public, the owner
// is not. A trade is two transactions (swap, then claim) because the output amount is
// only known once the swap executes on-chain. Positions are private records. Paying with a
// private USDCx record needs a `[MerkleProof; 2]` showing the signer is not on the USDCx
// freeze list (test_usdcx_freezelist.aleo); Shield derives it. Payouts go out as private
// USDCx records, or with the `_public` functions to the owner's public balance.

import flight_markets.aleo;
import test_usdcx_stablecoin.aleo;

const KIND_ARRIVAL: u8 = 1u8;
const KIND_DEPARTURE: u8 = 2u8;

// Market kinds: late by `param` minutes, bags on carousel `param`, gate changed before departure.
const MARKET_DELAY: u8 = 1u8;
const MARKET_CAROUSEL: u8 = 2u8;
const MARKET_GATE: u8 = 3u8;
const MAX_CAROUSEL: u32 = 10u32;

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

// swap_outputs[..].kind
const OUT_SHARES: u8 = 1u8;
const OUT_USDCX: u8 = 2u8;

// Trading fee, kept in the pool for liquidity providers.
const FEE_BPS: u128 = 200u128;
const BPS_DENOM: u128 = 10000u128;
// Smallest first deposit into an empty pool: 1 USDCx.
const MIN_LIQUIDITY: u64 = 1000000u64;
// Reserves and trade sizes stay below 2^62 so the sell maths fits in u128.
const MAX_AMOUNT: u64 = 4611686018427387904u64;

// config keys
const CFG_OWNER: u8 = 3u8;

// Domain of Shield's `program-scoped-blinded-address`; changing it breaks wallet-derived claims.
const BLINDING_DOMAIN: field = 11835072102227764468342786961086432175093421716844963782363567713633field;

// `yes_pool` / `no_pool` are the pool's reserves of YES and NO shares. The price of YES is
// no_pool / (yes_pool + no_pool). `threshold_minutes` is set for delay markets only; the
// others have a `market_types` entry.
export struct Market {
    flight_key: field,
    threshold_minutes: u32,
    yes_pool: u64,
    no_pool: u64,
    state: u8,
    creator: address,
    lp_supply: u64,
    // USDCx base units backing every outstanding YES+NO pair of this market.
    collateral: u64,
}

export struct MarketKey {
    flight_key: field,
    threshold_minutes: u32,
}

// What a market asks. Delay markets have no entry and read as
// { kind: MARKET_DELAY, param: threshold_minutes }.
export struct MarketType {
    kind: u8,
    param: u32,
}

// Result of a swap, waiting for its owner to claim it.
export struct SwapOutput {
    blinded: address,
    kind: u8,
    market_id: u64,
    side: u8,
    amount: u64,
}

// Public state of a liquidity position; the owner holds the matching PositionNFT record.
export struct Position {
    market_id: u64,
    lp: u64,
    owed_yes: u64,
    owed_no: u64,
}

export struct PositionSeed {
    holder: address,
    market_id: u64,
    seed: field,
}

struct SwapResult {
    market: Market,
    amount_out: u64,
}

struct LiquidityResult {
    market: Market,
    lp: u64,
    owed_yes: u64,
    owed_no: u64,
}

// Outcome rule (docs/00-overview.md §4.6). Returns true for YES.
fn outcome_yes(status: u8, scheduled_time: u64, actual_time: u64, threshold_minutes: u32) -> bool {
    // No `actual - scheduled` here: both sides of a ternary are evaluated on-chain, so that
    // subtraction would underflow and halt settle_market for every early arrival.
    let completed_late: bool = status == STATUS_COMPLETED && actual_time >= scheduled_time + (threshold_minutes as u64) * 60u64;
    return status == STATUS_CANCELLED || status == STATUS_DIVERTED || completed_late;
}

fn allowed_threshold(t: u32) -> bool {
    return t == 15u32 || t == 30u32 || t == 45u32 || t == 60u32 || t == 120u32 || t == 180u32;
}

// The public address a swap output is stored under. Same formula as Shield Swap, so the
// wallet's `program-scoped-blinding-factor` can issue and recover the factor.
fn blinded_address(prog: address, holder: address, blinding_factor: field) -> address {
    return Poseidon8::hash_to_address_raw([prog as field, BLINDING_DOMAIN, holder as field, blinding_factor]);
}

fn with_pools(m: Market, yes_pool: u64, no_pool: u64, lp_supply: u64, collateral: u64) -> Market {
    return Market {
        flight_key: m.flight_key,
        threshold_minutes: m.threshold_minutes,
        yes_pool: yes_pool,
        no_pool: no_pool,
        state: m.state,
        creator: m.creator,
        lp_supply: lp_supply,
        collateral: collateral,
    };
}

fn with_state(m: Market, state: u8) -> Market {
    return Market {
        flight_key: m.flight_key,
        threshold_minutes: m.threshold_minutes,
        yes_pool: m.yes_pool,
        no_pool: m.no_pool,
        state: state,
        creator: m.creator,
        lp_supply: m.lp_supply,
        collateral: m.collateral,
    };
}

fn blank_details(flight_key: field) -> flight_markets.aleo::FlightDetails {
    return flight_markets.aleo::FlightDetails { version: 0u8, flight_key: flight_key, stage: 0u8, gate: 0u32, carousel: 0u8 };
}

// floor(sqrt(x)).
fn isqrt(x: u128) -> u128 {
    let r: u128 = 0u128;
    for i: u8 in 0u8..64u8 {
        let candidate: u128 = r | (1u128 << (63u8 - i));
        r = candidate * candidate <= x ? candidate : r;
    }
    return r;
}

// Shares received for `amount_in` base units. `r_out` is the reserve of the side being
// bought. The whole payment is minted into YES+NO pairs; the pool keeps enough of the
// bought side that the product of reserves does not fall, and the fee stays in the pool.
fn buy_out(r_out: u64, r_other: u64, amount_in: u64) -> u64 {
    let fee: u128 = (amount_in as u128) * FEE_BPS / BPS_DENOM;
    let net: u128 = (amount_in as u128) - fee;
    let k: u128 = (r_out as u128) * (r_other as u128);
    let denom: u128 = (r_other as u128) + net;
    let safe_denom: u128 = denom == 0u128 ? 1u128 : denom;
    let keep: u128 = (k + safe_denom - 1u128) / safe_denom;
    return ((r_out as u128) + net - keep) as u64;
}

// Base units released (before the fee) for selling `amount_in` shares into the reserve
// `r_in`. The pool burns that many YES+NO pairs; this is the largest count that keeps the
// product of reserves from falling.
fn sell_gross(r_in: u64, r_other: u64, amount_in: u64) -> u64 {
    let a: u128 = (r_in as u128) + (amount_in as u128);
    let b: u128 = r_other as u128;
    let sum: u128 = a + b;
    let disc: u128 = sum * sum - 4u128 * (amount_in as u128) * b;
    let root: u128 = isqrt(disc);
    let root_up: u128 = root * root == disc ? root : root + 1u128;
    return ((sum - root_up) / 2u128) as u64;
}

fn apply_buy(m: Market, side: u8, amount_in: u64) -> SwapResult {
    let yes: bool = side == SIDE_YES;
    let r_out: u64 = yes ? m.yes_pool : m.no_pool;
    let r_other: u64 = yes ? m.no_pool : m.yes_pool;
    let out: u64 = buy_out(r_out, r_other, amount_in);
    let new_out: u64 = r_out + amount_in - out;
    let new_other: u64 = r_other + amount_in;
    return SwapResult {
        market: with_pools(m, yes ? new_out : new_other, yes ? new_other : new_out, m.lp_supply, m.collateral + amount_in),
        amount_out: out,
    };
}

fn apply_sell(m: Market, side: u8, amount_in: u64) -> SwapResult {
    let yes: bool = side == SIDE_YES;
    let r_in: u64 = yes ? m.yes_pool : m.no_pool;
    let r_other: u64 = yes ? m.no_pool : m.yes_pool;
    let gross: u64 = sell_gross(r_in, r_other, amount_in);
    let fee: u64 = ((gross as u128) * FEE_BPS / BPS_DENOM) as u64;
    let net: u64 = gross - fee;
    let new_in: u64 = r_in + amount_in - net;
    let new_other: u64 = r_other - net;
    return SwapResult {
        market: with_pools(m, yes ? new_in : new_other, yes ? new_other : new_in, m.lp_supply, m.collateral - net),
        amount_out: net,
    };
}

// Adds `amount` base units of liquidity. An empty pool opens at `init_yes_bps` (the
// probability of YES in basis points); otherwise the deposit follows the current price.
// The part of the minted pairs that would move the price is credited to the provider.
fn apply_add(m: Market, amount: u64, init_yes_bps: u16) -> LiquidityResult {
    let empty: bool = m.lp_supply == 0u64;
    let p: u128 = init_yes_bps as u128;
    let q: u128 = BPS_DENOM - p;
    let amt: u128 = amount as u128;

    // Empty pool: no_pool : yes_pool = p : q, the larger side takes the whole deposit.
    let safe_p: u128 = p == 0u128 ? 1u128 : p;
    let safe_q: u128 = q == 0u128 ? 1u128 : q;
    let init_yes: u128 = p <= q ? amt : amt * q / safe_p;
    let init_no: u128 = p <= q ? amt * p / safe_q : amt;

    // Existing pool: add in proportion to the reserves.
    let big: u64 = m.yes_pool > m.no_pool ? m.yes_pool : m.no_pool;
    let safe_big: u128 = big == 0u64 ? 1u128 : big as u128;
    let more_yes: u128 = amt * (m.yes_pool as u128) / safe_big;
    let more_no: u128 = amt * (m.no_pool as u128) / safe_big;
    let more_lp: u128 = amt * (m.lp_supply as u128) / safe_big;

    let add_yes: u64 = (empty ? init_yes : more_yes) as u64;
    let add_no: u64 = (empty ? init_no : more_no) as u64;
    let lp: u64 = (empty ? amt : more_lp) as u64;
    return LiquidityResult {
        market: with_pools(m, m.yes_pool + add_yes, m.no_pool + add_no, m.lp_supply + lp, m.collateral + amount),
        lp: lp,
        owed_yes: amount - add_yes,
        owed_no: amount - add_no,
    };
}

program flight_markets_usdcx.aleo {
    mapping config: u8 => address;
    mapping markets: u64 => Market;
    mapping market_count: u8 => u64;
    mapping market_key_used: field => bool;
    // Swap results by the trader's public nonce, until claimed.
    mapping swap_outputs: field => SwapOutput;
    // Every blinded address ever used; the wallet reads this to pick an unused one.
    mapping used_blinded_addresses: address => bool;
    // Liquidity positions by position id.
    mapping positions: field => Position;
    // Market kind and parameter, for markets made by create_typed_market.
    mapping market_types: u64 => MarketType;

    // An amount of YES or NO shares of one market.
    record Share {
        owner: address,
        market_id: u64,
        side: u8,
        amount: u64,
    }

    // Ownership of the liquidity position `position_id`.
    record PositionNFT {
        owner: address,
        position_id: field,
        market_id: u64,
    }

    // ---------------------------------------------------------------- admin

    // Hands the right to upgrade the program to another account: the constructor only accepts
    // an upgrade deployed by config[CFG_OWNER].
    fn set_owner(public new_owner: address) -> Final {
        let caller: address = std::ctx::caller();
        return final {
            assert_eq(caller, config.get(CFG_OWNER));
            config.set(CFG_OWNER, new_owner);
        };
    }

    // -------------------------------------------------------------- markets

    // Permissionless: one market per flight and threshold, on a flight the verifier has
    // registered in flight_markets.aleo. It trades once it has liquidity.
    fn create_market(public flight_key: field, public threshold_minutes: u32) -> Final {
        let caller: address = std::ctx::caller();
        assert(allowed_threshold(threshold_minutes));
        let mk: field = BHP256::hash_to_field(MarketKey { flight_key, threshold_minutes });
        return final {
            let reg: flight_markets.aleo::FlightRegistration = flight_markets.aleo::flights.get(flight_key);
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
                lp_supply: 0u64,
                collateral: 0u64,
            });
            market_count.set(0u8, id + 1u64);
        };
    }

    // Permissionless, like create_market, for the other kinds: bags on carousel `param` (an
    // arrival) or a gate change before departure (a departure with a baseline gate; param 0).
    fn create_typed_market(public flight_key: field, public market_kind: u8, public param: u32) -> Final {
        let caller: address = std::ctx::caller();
        assert((market_kind == MARKET_CAROUSEL && param >= 1u32 && param <= MAX_CAROUSEL) || (market_kind == MARKET_GATE && param == 0u32));
        // kind * 1000 + param never meets a delay threshold, so the key space is shared safely.
        let mk: field = BHP256::hash_to_field(MarketKey { flight_key, threshold_minutes: (market_kind as u32) * 1000u32 + param });
        return final {
            let reg: flight_markets.aleo::FlightRegistration = flight_markets.aleo::flights.get(flight_key);
            assert(std::ctx::block_height() < reg.close_height);
            let base: flight_markets.aleo::FlightDetails = flight_markets.aleo::baselines.get_or_use(flight_key, blank_details(flight_key));
            assert(market_kind == MARKET_CAROUSEL ? reg.kind == KIND_ARRIVAL : reg.kind == KIND_DEPARTURE && base.gate != 0u32);
            assert(!market_key_used.get_or_use(mk, false));
            market_key_used.set(mk, true);
            let id: u64 = market_count.get_or_use(0u8, 0u64);
            markets.set(id, Market {
                flight_key: flight_key,
                threshold_minutes: 0u32,
                yes_pool: 0u64,
                no_pool: 0u64,
                state: OPEN,
                creator: caller,
                lp_supply: 0u64,
                collateral: 0u64,
            });
            market_types.set(id, MarketType { kind: market_kind, param: param });
            market_count.set(0u8, id + 1u64);
        };
    }

    // Permissionless: computes the outcome from the signed result in flight_markets.aleo, and
    // for carousel and gate markets from the signed details. Every input is read without
    // halting first (both sides of a ternary run on-chain), then the kind picks the answer.
    fn settle_market(public market_id: u64) -> Final {
        return final {
            let m: Market = markets.get(market_id);
            assert_eq(m.state, OPEN);
            let t: MarketType = market_types.get_or_use(market_id, MarketType { kind: MARKET_DELAY, param: m.threshold_minutes });
            let res: flight_markets.aleo::FlightResult = flight_markets.aleo::results.get(m.flight_key);
            let reg: flight_markets.aleo::FlightRegistration = flight_markets.aleo::flights.get(m.flight_key);
            let fin: flight_markets.aleo::FlightDetails = flight_markets.aleo::details.get_or_use(m.flight_key, blank_details(m.flight_key));
            let base: flight_markets.aleo::FlightDetails = flight_markets.aleo::baselines.get_or_use(m.flight_key, blank_details(m.flight_key));
            assert(t.kind == MARKET_DELAY || flight_markets.aleo::details.contains(m.flight_key));
            let late: bool = outcome_yes(res.status, reg.scheduled_time, res.actual_time, t.param);
            let on_carousel: bool = (fin.carousel as u32) == t.param;
            let gate_changed: bool = fin.gate != 0u32 && fin.gate != base.gate;
            let yes: bool = t.kind == MARKET_DELAY ? late : (t.kind == MARKET_CAROUSEL ? on_carousel : gate_changed);
            markets.set(market_id, with_state(m, yes ? SETTLED_YES : SETTLED_NO));
        };
    }

    // Permissionless: no result (for carousel and gate markets: no final details) by the
    // deadline. Every share then redeems for half a base unit.
    fn void_market(public market_id: u64) -> Final {
        return final {
            let m: Market = markets.get(market_id);
            assert_eq(m.state, OPEN);
            let t: MarketType = market_types.get_or_use(market_id, MarketType { kind: MARKET_DELAY, param: m.threshold_minutes });
            assert(t.kind == MARKET_DELAY ? !flight_markets.aleo::results.contains(m.flight_key) : !flight_markets.aleo::details.contains(m.flight_key));
            let reg: flight_markets.aleo::FlightRegistration = flight_markets.aleo::flights.get(m.flight_key);
            assert(std::ctx::block_height() >= reg.deadline_height);
            markets.set(market_id, with_state(m, VOID));
        };
    }

    // -------------------------------------------------------------- trading
    //
    // Trading stays open until a result is stored for the flight. The trader picks a fresh
    // public `nonce` to find the output again, and a private `blinding_factor` that only
    // they can reproduce to claim it.

    // Buys `side` shares with a private USDCx record. Returns the change. `proof` shows the
    // signer is not on the USDCx freeze list.
    fn buy(
        pay: test_usdcx_stablecoin.aleo::Token,
        blinding_factor: field,
        public nonce: field,
        public market_id: u64,
        public side: u8,
        public amount_in: u64,
        public min_shares_out: u64,
        proof: [test_usdcx_stablecoin.aleo::MerkleProof; 2],
    ) -> (test_usdcx_stablecoin.aleo::Token, Final) {
        assert(side == SIDE_YES || side == SIDE_NO);
        assert(amount_in > 0u64 && amount_in < MAX_AMOUNT);
        let blinded: address = blinded_address(std::ctx::addr(), std::ctx::signer(), blinding_factor);
        let (compliance, change, paid): (test_usdcx_stablecoin.aleo::ComplianceRecord, test_usdcx_stablecoin.aleo::Token, Final) =
            test_usdcx_stablecoin.aleo::transfer_private_to_public(std::ctx::addr(), amount_in as u128, pay, proof);
        return (change, final {
            let m: Market = markets.get(market_id);
            assert_eq(m.state, OPEN);
            assert(!flight_markets.aleo::results.contains(m.flight_key));
            assert(m.yes_pool > 0u64 && m.no_pool > 0u64);
            assert(!swap_outputs.contains(nonce));
            assert(!used_blinded_addresses.contains(blinded));
            used_blinded_addresses.set(blinded, true);

            let r: SwapResult = apply_buy(m, side, amount_in);
            assert(r.amount_out > 0u64 && r.amount_out >= min_shares_out);
            assert(r.market.yes_pool < MAX_AMOUNT && r.market.no_pool < MAX_AMOUNT);
            markets.set(market_id, r.market);
            swap_outputs.set(nonce, SwapOutput { blinded: blinded, kind: OUT_SHARES, market_id: market_id, side: side, amount: r.amount_out });
            paid.run();
        });
    }

    // Same as `buy`, paid from the signer's public USDCx balance. The payment then shows the buyer.
    fn buy_public(
        blinding_factor: field,
        public nonce: field,
        public market_id: u64,
        public side: u8,
        public amount_in: u64,
        public min_shares_out: u64,
    ) -> Final {
        assert(side == SIDE_YES || side == SIDE_NO);
        assert(amount_in > 0u64 && amount_in < MAX_AMOUNT);
        let blinded: address = blinded_address(std::ctx::addr(), std::ctx::signer(), blinding_factor);
        let paid: Final = test_usdcx_stablecoin.aleo::transfer_public_as_signer(std::ctx::addr(), amount_in as u128);
        return final {
            let m: Market = markets.get(market_id);
            assert_eq(m.state, OPEN);
            assert(!flight_markets.aleo::results.contains(m.flight_key));
            assert(m.yes_pool > 0u64 && m.no_pool > 0u64);
            assert(!swap_outputs.contains(nonce));
            assert(!used_blinded_addresses.contains(blinded));
            used_blinded_addresses.set(blinded, true);

            let r: SwapResult = apply_buy(m, side, amount_in);
            assert(r.amount_out > 0u64 && r.amount_out >= min_shares_out);
            assert(r.market.yes_pool < MAX_AMOUNT && r.market.no_pool < MAX_AMOUNT);
            markets.set(market_id, r.market);
            swap_outputs.set(nonce, SwapOutput { blinded: blinded, kind: OUT_SHARES, market_id: market_id, side: side, amount: r.amount_out });
            paid.run();
        };
    }

    // Sells `amount_in` shares back to the pool. Returns the unsold shares.
    fn sell(
        shares: Share,
        blinding_factor: field,
        public nonce: field,
        public amount_in: u64,
        public min_usdcx_out: u64,
    ) -> (Share, Final) {
        assert(amount_in > 0u64 && amount_in < MAX_AMOUNT);
        let blinded: address = blinded_address(std::ctx::addr(), std::ctx::signer(), blinding_factor);
        let market_id: u64 = shares.market_id;
        let side: u8 = shares.side;
        let change: Share = Share { owner: shares.owner, market_id: market_id, side: side, amount: shares.amount - amount_in };
        return (change, final {
            let m: Market = markets.get(market_id);
            assert_eq(m.state, OPEN);
            assert(!flight_markets.aleo::results.contains(m.flight_key));
            assert(m.yes_pool > 0u64 && m.no_pool > 0u64);
            assert(!swap_outputs.contains(nonce));
            assert(!used_blinded_addresses.contains(blinded));
            used_blinded_addresses.set(blinded, true);

            let r: SwapResult = apply_sell(m, side, amount_in);
            assert(r.amount_out > 0u64 && r.amount_out >= min_usdcx_out);
            assert(r.market.yes_pool > 0u64 && r.market.no_pool > 0u64);
            assert(r.market.yes_pool < MAX_AMOUNT && r.market.no_pool < MAX_AMOUNT);
            markets.set(market_id, r.market);
            swap_outputs.set(nonce, SwapOutput { blinded: blinded, kind: OUT_USDCX, market_id: market_id, side: side, amount: r.amount_out });
        });
    }

    // Second step of a buy: turns the stored output into a private Share record.
    fn claim_shares(
        blinding_factor: field,
        public nonce: field,
        public market_id: u64,
        public side: u8,
        public amount: u64,
    ) -> (Share, Final) {
        let holder: address = std::ctx::signer();
        let blinded: address = blinded_address(std::ctx::addr(), holder, blinding_factor);
        let shares: Share = Share { owner: holder, market_id: market_id, side: side, amount: amount };
        return (shares, final {
            let o: SwapOutput = swap_outputs.get(nonce);
            assert_eq(o.blinded, blinded);
            assert_eq(o.kind, OUT_SHARES);
            assert_eq(o.market_id, market_id);
            assert_eq(o.side, side);
            assert_eq(o.amount, amount);
            swap_outputs.remove(nonce);
        });
    }

    // Second step of a sell: pays the stored output out as a private USDCx record.
    fn claim_usdcx(blinding_factor: field, public nonce: field, public amount: u64) -> (test_usdcx_stablecoin.aleo::Token, Final) {
        let holder: address = std::ctx::signer();
        let blinded: address = blinded_address(std::ctx::addr(), holder, blinding_factor);
        let (compliance, paid_record, paid): (test_usdcx_stablecoin.aleo::ComplianceRecord, test_usdcx_stablecoin.aleo::Token, Final) =
            test_usdcx_stablecoin.aleo::transfer_public_to_private(holder, amount as u128);
        return (paid_record, final {
            let o: SwapOutput = swap_outputs.get(nonce);
            assert_eq(o.blinded, blinded);
            assert_eq(o.kind, OUT_USDCX);
            assert_eq(o.amount, amount);
            swap_outputs.remove(nonce);
            paid.run();
        });
    }

    // --------------------------------------------------------------- shares

    // After settlement: a winning share pays one base unit, a losing one nothing. In a voided
    // market every share pays half. `payout` must be exactly what the record is worth.
    fn redeem(shares: Share, public payout: u64) -> (test_usdcx_stablecoin.aleo::Token, Final) {
        let market_id: u64 = shares.market_id;
        let side: u8 = shares.side;
        let amount: u64 = shares.amount;
        let (compliance, paid_record, paid): (test_usdcx_stablecoin.aleo::ComplianceRecord, test_usdcx_stablecoin.aleo::Token, Final) =
            test_usdcx_stablecoin.aleo::transfer_public_to_private(shares.owner, payout as u128);
        return (paid_record, final {
            let m: Market = markets.get(market_id);
            assert(m.state != OPEN);
            let won: bool = (m.state == SETTLED_YES && side == SIDE_YES) || (m.state == SETTLED_NO && side == SIDE_NO);
            let worth: u64 = m.state == VOID ? amount / 2u64 : (won ? amount : 0u64);
            assert_eq(payout, worth);
            markets.set(market_id, with_pools(m, m.yes_pool, m.no_pool, m.lp_supply, m.collateral - payout));
            paid.run();
        });
    }

    // Same as `redeem`, paid to the owner's public USDCx balance. The payout then shows the owner.
    fn redeem_public(shares: Share, public payout: u64) -> Final {
        let market_id: u64 = shares.market_id;
        let side: u8 = shares.side;
        let amount: u64 = shares.amount;
        let paid: Final = test_usdcx_stablecoin.aleo::transfer_public(shares.owner, payout as u128);
        return final {
            let m: Market = markets.get(market_id);
            assert(m.state != OPEN);
            let won: bool = (m.state == SETTLED_YES && side == SIDE_YES) || (m.state == SETTLED_NO && side == SIDE_NO);
            let worth: u64 = m.state == VOID ? amount / 2u64 : (won ? amount : 0u64);
            assert_eq(payout, worth);
            markets.set(market_id, with_pools(m, m.yes_pool, m.no_pool, m.lp_supply, m.collateral - payout));
            paid.run();
        };
    }

    // One YES plus one NO share is always worth one base unit, whatever the outcome.
    fn merge(yes: Share, no: Share, public amount: u64) -> (Share, Share, test_usdcx_stablecoin.aleo::Token, Final) {
        assert(amount > 0u64);
        assert_eq(yes.side, SIDE_YES);
        assert_eq(no.side, SIDE_NO);
        assert_eq(yes.market_id, no.market_id);
        let market_id: u64 = yes.market_id;
        let yes_left: Share = Share { owner: yes.owner, market_id: market_id, side: SIDE_YES, amount: yes.amount - amount };
        let no_left: Share = Share { owner: no.owner, market_id: market_id, side: SIDE_NO, amount: no.amount - amount };
        let (compliance, paid_record, paid): (test_usdcx_stablecoin.aleo::ComplianceRecord, test_usdcx_stablecoin.aleo::Token, Final) =
            test_usdcx_stablecoin.aleo::transfer_public_to_private(yes.owner, amount as u128);
        return (yes_left, no_left, paid_record, final {
            let m: Market = markets.get(market_id);
            markets.set(market_id, with_pools(m, m.yes_pool, m.no_pool, m.lp_supply, m.collateral - amount));
            paid.run();
        });
    }

    fn join_shares(a: Share, b: Share) -> Share {
        assert_eq(a.market_id, b.market_id);
        assert_eq(a.side, b.side);
        return Share { owner: a.owner, market_id: a.market_id, side: a.side, amount: a.amount + b.amount };
    }

    // ------------------------------------------------------------ liquidity
    //
    // Anyone can provide liquidity while the market trades. The position's amounts are
    // public under `position_id`; the PositionNFT record keeps its owner private.

    // Adds liquidity from a private USDCx record. `seed` is any private value the owner has
    // not used for this market before. `init_yes_bps` only matters for an empty pool. `proof`
    // shows the signer is not on the USDCx freeze list.
    fn add_liquidity(
        pay: test_usdcx_stablecoin.aleo::Token,
        seed: field,
        public market_id: u64,
        public amount: u64,
        public init_yes_bps: u16,
        proof: [test_usdcx_stablecoin.aleo::MerkleProof; 2],
    ) -> (PositionNFT, test_usdcx_stablecoin.aleo::Token, Final) {
        assert(amount > 0u64 && amount < MAX_AMOUNT);
        assert(init_yes_bps >= 100u16 && init_yes_bps <= 9900u16);
        let holder: address = std::ctx::signer();
        let position_id: field = BHP256::hash_to_field(PositionSeed { holder: holder, market_id: market_id, seed: seed });
        let nft: PositionNFT = PositionNFT { owner: holder, position_id: position_id, market_id: market_id };
        let (compliance, change, paid): (test_usdcx_stablecoin.aleo::ComplianceRecord, test_usdcx_stablecoin.aleo::Token, Final) =
            test_usdcx_stablecoin.aleo::transfer_private_to_public(std::ctx::addr(), amount as u128, pay, proof);
        return (nft, change, final {
            let m: Market = markets.get(market_id);
            assert_eq(m.state, OPEN);
            assert(!flight_markets.aleo::results.contains(m.flight_key));
            assert(!positions.contains(position_id));
            assert(m.lp_supply > 0u64 || amount >= MIN_LIQUIDITY);

            let r: LiquidityResult = apply_add(m, amount, init_yes_bps);
            assert(r.lp > 0u64);
            assert(r.market.yes_pool > 0u64 && r.market.no_pool > 0u64);
            assert(r.market.yes_pool < MAX_AMOUNT && r.market.no_pool < MAX_AMOUNT);
            markets.set(market_id, r.market);
            positions.set(position_id, Position { market_id: market_id, lp: r.lp, owed_yes: r.owed_yes, owed_no: r.owed_no });
            paid.run();
        });
    }

    // Same as `add_liquidity`, paid from the signer's public USDCx balance.
    fn add_liquidity_public(
        seed: field,
        public market_id: u64,
        public amount: u64,
        public init_yes_bps: u16,
    ) -> (PositionNFT, Final) {
        assert(amount > 0u64 && amount < MAX_AMOUNT);
        assert(init_yes_bps >= 100u16 && init_yes_bps <= 9900u16);
        let holder: address = std::ctx::signer();
        let position_id: field = BHP256::hash_to_field(PositionSeed { holder: holder, market_id: market_id, seed: seed });
        let nft: PositionNFT = PositionNFT { owner: holder, position_id: position_id, market_id: market_id };
        let paid: Final = test_usdcx_stablecoin.aleo::transfer_public_as_signer(std::ctx::addr(), amount as u128);
        return (nft, final {
            let m: Market = markets.get(market_id);
            assert_eq(m.state, OPEN);
            assert(!flight_markets.aleo::results.contains(m.flight_key));
            assert(!positions.contains(position_id));
            assert(m.lp_supply > 0u64 || amount >= MIN_LIQUIDITY);

            let r: LiquidityResult = apply_add(m, amount, init_yes_bps);
            assert(r.lp > 0u64);
            assert(r.market.yes_pool > 0u64 && r.market.no_pool > 0u64);
            assert(r.market.yes_pool < MAX_AMOUNT && r.market.no_pool < MAX_AMOUNT);
            markets.set(market_id, r.market);
            positions.set(position_id, Position { market_id: market_id, lp: r.lp, owed_yes: r.owed_yes, owed_no: r.owed_no });
            paid.run();
        });
    }

    // Takes `lp_amount` of the position out of the pool, at any time. The YES and NO shares
    // it stood for become owed to the position; `collect` pays them out.
    fn remove_liquidity(nft: PositionNFT, public lp_amount: u64) -> (PositionNFT, Final) {
        assert(lp_amount > 0u64);
        let position_id: field = nft.position_id;
        let market_id: u64 = nft.market_id;
        let kept: PositionNFT = PositionNFT { owner: nft.owner, position_id: position_id, market_id: market_id };
        return (kept, final {
            let p: Position = positions.get(position_id);
            assert_eq(p.market_id, market_id);
            let m: Market = markets.get(market_id);
            let supply: u128 = m.lp_supply as u128;
            let out_yes: u64 = ((m.yes_pool as u128) * (lp_amount as u128) / supply) as u64;
            let out_no: u64 = ((m.no_pool as u128) * (lp_amount as u128) / supply) as u64;
            markets.set(market_id, with_pools(m, m.yes_pool - out_yes, m.no_pool - out_no, m.lp_supply - lp_amount, m.collateral));
            positions.set(position_id, Position {
                market_id: market_id,
                lp: p.lp - lp_amount,
                owed_yes: p.owed_yes + out_yes,
                owed_no: p.owed_no + out_no,
            });
        });
    }

    // Pays out what the position is owed: `usdcx_out` YES+NO pairs as a private USDCx record,
    // plus `yes_out` and `no_out` as Share records.
    fn collect(
        nft: PositionNFT,
        public yes_out: u64,
        public no_out: u64,
        public usdcx_out: u64,
    ) -> (PositionNFT, Share, Share, test_usdcx_stablecoin.aleo::Token, Final) {
        let position_id: field = nft.position_id;
        let market_id: u64 = nft.market_id;
        let kept: PositionNFT = PositionNFT { owner: nft.owner, position_id: position_id, market_id: market_id };
        let yes_shares: Share = Share { owner: nft.owner, market_id: market_id, side: SIDE_YES, amount: yes_out };
        let no_shares: Share = Share { owner: nft.owner, market_id: market_id, side: SIDE_NO, amount: no_out };
        let (compliance, paid_record, paid): (test_usdcx_stablecoin.aleo::ComplianceRecord, test_usdcx_stablecoin.aleo::Token, Final) =
            test_usdcx_stablecoin.aleo::transfer_public_to_private(nft.owner, usdcx_out as u128);
        return (kept, yes_shares, no_shares, paid_record, final {
            let p: Position = positions.get(position_id);
            assert_eq(p.market_id, market_id);
            positions.set(position_id, Position {
                market_id: market_id,
                lp: p.lp,
                owed_yes: p.owed_yes - yes_out - usdcx_out,
                owed_no: p.owed_no - no_out - usdcx_out,
            });
            let m: Market = markets.get(market_id);
            markets.set(market_id, with_pools(m, m.yes_pool, m.no_pool, m.lp_supply, m.collateral - usdcx_out));
            paid.run();
        });
    }

    // Same as `collect`, with the USDCx paid to the owner's public balance. The payout then
    // shows the owner.
    fn collect_public(
        nft: PositionNFT,
        public yes_out: u64,
        public no_out: u64,
        public usdcx_out: u64,
    ) -> (PositionNFT, Share, Share, Final) {
        let position_id: field = nft.position_id;
        let market_id: u64 = nft.market_id;
        let kept: PositionNFT = PositionNFT { owner: nft.owner, position_id: position_id, market_id: market_id };
        let yes_shares: Share = Share { owner: nft.owner, market_id: market_id, side: SIDE_YES, amount: yes_out };
        let no_shares: Share = Share { owner: nft.owner, market_id: market_id, side: SIDE_NO, amount: no_out };
        let paid: Final = test_usdcx_stablecoin.aleo::transfer_public(nft.owner, usdcx_out as u128);
        return (kept, yes_shares, no_shares, final {
            let p: Position = positions.get(position_id);
            assert_eq(p.market_id, market_id);
            positions.set(position_id, Position {
                market_id: market_id,
                lp: p.lp,
                owed_yes: p.owed_yes - yes_out - usdcx_out,
                owed_no: p.owed_no - no_out - usdcx_out,
            });
            let m: Market = markets.get(market_id);
            markets.set(market_id, with_pools(m, m.yes_pool, m.no_pool, m.lp_supply, m.collateral - usdcx_out));
            paid.run();
        });
    }

    // -------------------------------------------------------------- helpers
    // Pure functions for off-chain code and tests; they never touch chain state.

    fn blinded_address_for(holder: address, blinding_factor: field) -> address {
        return blinded_address(std::ctx::addr(), holder, blinding_factor);
    }

    fn position_id_for(holder: address, market_id: u64, seed: field) -> field {
        return BHP256::hash_to_field(PositionSeed { holder: holder, market_id: market_id, seed: seed });
    }

    // Shares a buy of `amount_in` base units returns from these reserves.
    fn quote_buy(reserve_bought: u64, reserve_other: u64, amount_in: u64) -> u64 {
        return buy_out(reserve_bought, reserve_other, amount_in);
    }

    // Base units a sale of `amount_in` shares returns from these reserves, after the fee.
    fn quote_sell(reserve_sold: u64, reserve_other: u64, amount_in: u64) -> u64 {
        let gross: u64 = sell_gross(reserve_sold, reserve_other, amount_in);
        return gross - ((gross as u128) * FEE_BPS / BPS_DENOM) as u64;
    }

    // Upgradable by the account that deployed the first edition, or whoever it hands that to.
    @custom
    constructor() {
        if std::ctx::edition() == 0u16 {
            config.set(CFG_OWNER, std::ctx::program_owner());
        } else {
            assert_eq(std::ctx::program_owner(), config.get(CFG_OWNER));
        }
    }
}
