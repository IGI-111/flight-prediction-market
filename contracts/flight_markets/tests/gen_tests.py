#!/usr/bin/env python3
"""Regenerates test_flight_markets.leo and test_markets.leo with fresh signatures.

Leo tests can't sign, so signatures are produced here with `leo account sign`
(throwaway keys, deterministic seeds 4242 / 777) and baked into the test file.
Run from contracts/flight_markets inside the nix shell:  python3 tests/gen_tests.py

The test VM sits near genesis and can't advance blocks inside a test, so anything
that needs block.height >= close_height (successful resolve, settle, redeem, void)
is covered by scripts/e2e-devnode.sh instead.

Expected AMM amounts are computed here with the same integer maths as the contract.
"""
import math
import subprocess
from pathlib import Path

VERIFIER_PK = "APrivateKey1zkp6aZoQuQH3JYaJ4x69xy6e5aZGuRKHTUmcsccVucTaKuA"
VERIFIER = "aleo1txgqtngdpak0grxl359gt52ng73axuhm0kjsvdsz4mf55dh8rcrsrl7p33"
OTHER_PK = "APrivateKey1zkp3a919ozvmNkYssPj9HEJ8MjUhH4Cgd4ueSdapEh7nfaJ"
OTHER = "aleo1pq4p3a5xfqsr2ak8qp5m3e522g8mcry6gj72jut6qc0y0hmaz59qsk7e8z"
# In market tests the caller flight_markets sees is the test program itself;
# tests bind it as `me` via std::ctx::addr().
TEST_PROGRAM = "me"

FAR = 100_000_000  # far-future close height


def reg(fk, kind=1, sched=1000, close=FAR, deadline=2 * FAR):
    return (f"{{ version: 1u8, flight_key: {fk}field, kind: {kind}u8, scheduled_time: {sched}u64, "
            f"close_height: {close}u32, deadline_height: {deadline}u32 }}")


def res(fk, status, actual, evidence=7):
    return (f"{{ version: 1u8, flight_key: {fk}field, status: {status}u8, "
            f"actual_time: {actual}u64, evidence_hash: {evidence}field }}")


def sign(pk, msg):
    out = subprocess.run(["leo", "account", "sign", "--private-key", pk, "-m", msg],
                         capture_output=True, text=True, check=True).stdout
    return next(w for w in out.split() if w.startswith("sign1"))


P = "flight_markets.aleo"
R = f"{P}::FlightRegistration"
S = f"{P}::FlightResult"

REG_A = reg(1)
SIG_A = sign(VERIFIER_PK, REG_A)


def t(name, lines, checks="", should_fail=False):
    """lines: statements before the final block, each binding a Final named f0, f1, ..."""
    assert len(name) <= 31, name
    ann = "    @test\n" + ("    @should_fail\n" if should_fail else "")
    finals = [l.split(":")[0].split()[-1] for l in lines if l.strip().startswith("let f")]
    runs = "".join(f"            {f}.run();\n" for f in finals)
    if "me" in checks.replace("market", ""):
        lines = ["        let me: address = std::ctx::addr();"] + lines
    body = "\n".join(lines)
    return f"""{ann}    fn {name}() -> Final {{
{body}
        return final {{
{runs}{checks}        }};
    }}
"""


class Calls:
    """Numbers each Final so tests read as a sequence of calls."""

    def __init__(self):
        self.n = 0

    def _let(self, expr):
        line = f"        let f{self.n}: Final = {expr};"
        self.n += 1
        return line

    def init(self):
        return self._let(f"{P}::init({VERIFIER}, {VERIFIER})")

    def register(self, value, sig, signer=VERIFIER):
        return self._let(f"{P}::register_flight({R} {value},\n            {sig},\n            {signer})")

    def resolve(self, value, sig, signer=VERIFIER):
        return self._let(f"{P}::resolve_flight({S} {value},\n            {sig},\n            {signer})")

    def call(self, fn, *args):
        return self._let(f"{P}::{fn}({', '.join(args)})")


def c():
    return Calls()


tests = []

# --- registration ---------------------------------------------------------------
k = c(); tests.append(t("reg_valid_sig_stored", [k.init(), k.register(REG_A, SIG_A)],
                        f"            assert({P}::flights.contains(1field));\n"))
dep = reg(6, kind=2)
k = c(); tests.append(t("reg_departure_stored", [k.init(), k.register(dep, sign(VERIFIER_PK, dep))],
                        f"            assert_eq({P}::flights.get(6field).kind, 2u8);\n"))
k = c(); tests.append(t("reg_non_verifier_fails",
                        [k.init(), k.register(REG_A, sign(OTHER_PK, REG_A), OTHER)], should_fail=True))
k = c(); tests.append(t("reg_tampered_fails", [k.init(), k.register(reg(2), SIG_A)], should_fail=True))
k = c(); tests.append(t("reg_twice_fails", [k.init(), k.register(REG_A, SIG_A), k.register(REG_A, SIG_A)],
                        should_fail=True))
past = reg(3, close=0, deadline=5)
k = c(); tests.append(t("reg_close_in_past_fails", [k.init(), k.register(past, sign(VERIFIER_PK, past))],
                        should_fail=True))
bad_deadline = reg(4, close=FAR, deadline=FAR)
k = c(); tests.append(t("reg_deadline_le_close_fails",
                        [k.init(), k.register(bad_deadline, sign(VERIFIER_PK, bad_deadline))], should_fail=True))
bad_kind = reg(5, kind=3)
k = c(); tests.append(t("reg_bad_kind_fails", [k.init(), k.register(bad_kind, sign(VERIFIER_PK, bad_kind))],
                        should_fail=True))

# --- resolution (success path needs block advancement: see e2e) ------------------
done = res(1, 1, 3000)
k = c(); tests.append(t("res_before_close_fails",
                        [k.init(), k.register(REG_A, SIG_A), k.resolve(done, sign(VERIFIER_PK, done))],
                        should_fail=True))
unknown = res(99, 2, 0)
k = c(); tests.append(t("res_unregistered_fails", [k.init(), k.resolve(unknown, sign(VERIFIER_PK, unknown))],
                        should_fail=True))
no_time = res(1, 1, 0)
k = c(); tests.append(t("res_completed_no_time_fails",
                        [k.init(), k.register(REG_A, SIG_A), k.resolve(no_time, sign(VERIFIER_PK, no_time))],
                        should_fail=True))
cancelled_time = res(1, 2, 3000)
k = c(); tests.append(t("res_cancelled_w_time_fails",
                        [k.init(), k.register(REG_A, SIG_A),
                         k.resolve(cancelled_time, sign(VERIFIER_PK, cancelled_time))], should_fail=True))
bad_status = res(1, 4, 0)
k = c(); tests.append(t("res_unknown_status_fails",
                        [k.init(), k.register(REG_A, SIG_A), k.resolve(bad_status, sign(VERIFIER_PK, bad_status))],
                        should_fail=True))

# --- admin ----------------------------------------------------------------------
k = c(); tests.append(t("init_twice_fails", [k.init(), k.init()], should_fail=True))
k = c(); tests.append(t("set_verifier_rotates_key",
                        [k.init(), k.call("set_verifier", OTHER), k.register(REG_A, sign(OTHER_PK, REG_A), OTHER)],
                        f"            assert({P}::flights.contains(1field));\n"))
k = c(); tests.append(t("old_verifier_rejected",
                        [k.init(), k.call("set_verifier", OTHER), k.register(REG_A, SIG_A)], should_fail=True))
k = c(); tests.append(t("set_verifier_before_init_fails", [k.call("set_verifier", OTHER)], should_fail=True))
k = c(); tests.append(t("set_admin_hands_over",
                        [k.init(), k.call("set_admin", OTHER)],
                        f"            assert_eq({P}::config.get(1u8), {OTHER});\n"))
k = c(); tests.append(t("old_admin_loses_rights",
                        [k.init(), k.call("set_admin", OTHER), k.call("set_verifier", OTHER)], should_fail=True))
k = c(); tests.append(t("set_admin_before_init_fails", [k.call("set_admin", OTHER)], should_fail=True))
# The test program is not the account that deployed flight_markets, so it can't move the upgrade right.
k = c(); tests.append(t("set_owner_by_non_owner_fails", [k.call("set_owner", OTHER)], should_fail=True))

feed_tests, tests = tests, []

# --- AMM markets ----------------------------------------------------------------
FEE_BPS, BPS = 200, 10_000
ONE = 1_000_000  # microcredits per credit; one share pays one microcredit


def buy_out(r_out, r_other, amount):
    """Mirror of `buy_out` in main.leo."""
    net = amount - amount * FEE_BPS // BPS
    denom = r_other + net
    return r_out + net - (r_out * r_other + denom - 1) // denom


def sell_net(r_in, r_other, shares):
    """Mirror of `sell_gross` minus the fee in main.leo."""
    total = r_in + shares + r_other
    disc = total * total - 4 * shares * r_other
    root = math.isqrt(disc)
    gross = (total - (root if root * root == disc else root + 1)) // 2
    return gross - gross * FEE_BPS // BPS


NFT = f"{P}::PositionNFT"
SHARE = f"{P}::Share"
CREDITS = "credits.aleo::credits"
LIQ = 100 * ONE          # opening liquidity
PAY = 10 * ONE           # size of the test buys
YES_OUT = buy_out(LIQ, LIQ, PAY)
YES_POOL = LIQ + PAY - YES_OUT
NO_POOL = LIQ + PAY
SELL_OUT = sell_net(YES_POOL, NO_POOL, YES_OUT)
assert YES_OUT == 18_725_318 and sell_net(LIQ, LIQ, PAY) == 4_777_577, (YES_OUT, SELL_OUT)


def raw(name, body, checks="", should_fail=False):
    """A test whose calls return records. `body` lines bind Finals as f0, f1, ... in order."""
    assert len(name) <= 31, name
    ann = "    @test\n" + ("    @should_fail\n" if should_fail else "")
    finals = []
    for line in body:
        head = line.strip().split("=")[0]
        finals += [w.strip(" (),:") for w in head.replace(",", " ").split() if w.strip(" (),:").startswith("f") and w.strip(" (),:")[1:].isdigit()]
    runs = "".join(f"            {f}.run();\n" for f in finals)
    lines = "\n".join("        " + l for l in body)
    return f"""{ann}    fn {name}() -> Final {{
{lines}
        return final {{
{runs}{checks}        }};
    }}
"""


def market(n=0):
    """init, register flight 1 and create its 30-minute market: binds f0..f2."""
    return [f"let f0: Final = {P}::init({VERIFIER}, {VERIFIER});",
            f"let f1: Final = {P}::register_flight({R} {REG_A},\n            {SIG_A},\n            {VERIFIER});",
            f"let f2: Final = {P}::create_market(1field, 30u32);"]


def add_liq(i, amount=LIQ, bps=5000, seed=7, name="nft"):
    return f"let ({name}, f{i}): ({NFT}, Final) = {P}::add_liquidity_public({seed}field, 0u64, {amount}u64, {bps}u16);"


def buy(i, factor=11, nonce=1, side=1, amount=PAY, min_out=0):
    return f"let f{i}: Final = {P}::buy_public({factor}field, {nonce}field, 0u64, {side}u8, {amount}u64, {min_out}u64);"


def claim(i, factor=11, nonce=1, side=1, amount=YES_OUT, name="sh"):
    return f"let ({name}, f{i}): ({SHARE}, Final) = {P}::claim_shares({factor}field, {nonce}field, 0u64, {side}u8, {amount}u64);"


M = f"{P}::markets.get(0u64)"
ME = "let me: address = std::ctx::signer();"
PID = f"BHP256::hash_to_field({P}::PositionSeed {{ holder: me, market_id: 0u64, seed: 7field }})"

k = c(); tests.append(t("create_market_ok",
                        [k.init(), k.register(REG_A, SIG_A), k.call("create_market", "1field", "30u32"),
                         k.call("create_market", "1field", "60u32")],
                        f"            assert_eq({P}::market_count.get(0u8), 2u64);\n"
                        f"            assert_eq({P}::markets.get(0u64).threshold_minutes, 30u32);\n"
                        f"            assert_eq({P}::markets.get(1u64).threshold_minutes, 60u32);\n"
                        f"            assert_eq({P}::markets.get(1u64).state, 0u8);\n"
                        f"            assert_eq({P}::markets.get(1u64).lp_supply, 0u64);\n"))
k = c(); tests.append(t("create_market_bad_thresh_fails",
                        [k.init(), k.register(REG_A, SIG_A), k.call("create_market", "1field", "20u32")],
                        should_fail=True))
k = c(); tests.append(t("create_market_dup_fails",
                        [k.init(), k.register(REG_A, SIG_A), k.call("create_market", "1field", "30u32"),
                         k.call("create_market", "1field", "30u32")], should_fail=True))
k = c(); tests.append(t("create_market_unreg_fails",
                        [k.init(), k.call("create_market", "1field", "30u32")], should_fail=True))
k = c(); tests.append(t("settle_without_result_fails",
                        [k.init(), k.register(REG_A, SIG_A), k.call("create_market", "1field", "30u32"),
                         k.call("settle_market", "0u64")], should_fail=True))
k = c(); tests.append(t("void_before_deadline_fails",
                        [k.init(), k.register(REG_A, SIG_A), k.call("create_market", "1field", "30u32"),
                         k.call("void_market", "0u64")], should_fail=True))

# liquidity
tests.append(raw("add_liquidity_opens_at_half", [ME] + market() + [add_liq(3)],
                 f"            assert_eq({M}.yes_pool, {LIQ}u64);\n"
                 f"            assert_eq({M}.no_pool, {LIQ}u64);\n"
                 f"            assert_eq({M}.lp_supply, {LIQ}u64);\n"
                 f"            assert_eq({M}.collateral, {LIQ}u64);\n"
                 f"            let p: {P}::Position = {P}::positions.get({PID});\n"
                 f"            assert_eq(p.lp, {LIQ}u64);\n"
                 f"            assert_eq(p.owed_yes, 0u64);\n"
                 f"            assert_eq(p.owed_no, 0u64);\n"))
# 20% YES: no_pool / (yes_pool + no_pool) = 25 / 125; the unused NO shares are owed to the provider.
tests.append(raw("add_liquidity_opens_skewed", [ME] + market() + [add_liq(3, bps=2000)],
                 f"            assert_eq({M}.yes_pool, {LIQ}u64);\n"
                 f"            assert_eq({M}.no_pool, {LIQ // 4}u64);\n"
                 f"            let p: {P}::Position = {P}::positions.get({PID});\n"
                 f"            assert_eq(p.owed_yes, 0u64);\n"
                 f"            assert_eq(p.owed_no, {LIQ - LIQ // 4}u64);\n"))
# A second deposit follows the current price and gets LP shares pro rata.
tests.append(raw("add_liquidity_follows_price", [ME] + market() + [add_liq(3, bps=2000), add_liq(4, amount=LIQ // 2, seed=8, name="nft2")],
                 f"            assert_eq({M}.yes_pool, {LIQ + LIQ // 2}u64);\n"
                 f"            assert_eq({M}.no_pool, {LIQ // 4 + LIQ // 8}u64);\n"
                 f"            assert_eq({M}.lp_supply, {LIQ + LIQ // 2}u64);\n"
                 f"            assert_eq({M}.collateral, {LIQ + LIQ // 2}u64);\n"))
tests.append(raw("add_liquidity_too_small_fails", market() + [add_liq(3, amount=ONE - 1)], should_fail=True))
tests.append(raw("add_liquidity_bad_price_fails", market() + [add_liq(3, bps=0)], should_fail=True))
tests.append(raw("add_liquidity_same_seed_fails", market() + [add_liq(3), add_liq(4, name="nft2")], should_fail=True))

# buying
tests.append(raw("buy_moves_price", market() + [add_liq(3), buy(4)],
                 f"            assert_eq({M}.yes_pool, {YES_POOL}u64);\n"
                 f"            assert_eq({M}.no_pool, {NO_POOL}u64);\n"
                 f"            assert_eq({M}.collateral, {LIQ + PAY}u64);\n"
                 f"            let o: {P}::SwapOutput = {P}::swap_outputs.get(1field);\n"
                 f"            assert_eq(o.kind, 1u8);\n"
                 f"            assert_eq(o.side, 1u8);\n"
                 f"            assert_eq(o.amount, {YES_OUT}u64);\n"
                 f"            assert({P}::used_blinded_addresses.contains(o.blinded));\n"))
tests.append(raw("buy_no_side", market() + [add_liq(3), buy(4, side=2)],
                 f"            assert_eq({M}.yes_pool, {NO_POOL}u64);\n"
                 f"            assert_eq({M}.no_pool, {YES_POOL}u64);\n"))
tests.append(raw("buy_min_out_fails", market() + [add_liq(3), buy(4, min_out=YES_OUT + 1)], should_fail=True))
tests.append(raw("buy_empty_pool_fails", market() + [buy(3)], should_fail=True))
tests.append(raw("buy_bad_side_fails", market() + [add_liq(3), buy(4, side=3)], should_fail=True))
tests.append(raw("buy_nonce_reuse_fails", market() + [add_liq(3), buy(4), buy(5, factor=12)], should_fail=True))
tests.append(raw("buy_blinded_reuse_fails", market() + [add_liq(3), buy(4), buy(5, nonce=2)], should_fail=True))

# claiming
tests.append(raw("claim_shares_clears_output", market() + [add_liq(3), buy(4), claim(5)],
                 f"            assert(!{P}::swap_outputs.contains(1field));\n"))
tests.append(raw("claim_wrong_factor_fails", market() + [add_liq(3), buy(4), claim(5, factor=12)], should_fail=True))
tests.append(raw("claim_wrong_amount_fails", market() + [add_liq(3), buy(4), claim(5, amount=YES_OUT + 1)], should_fail=True))
tests.append(raw("claim_wrong_side_fails", market() + [add_liq(3), buy(4), claim(5, side=2)], should_fail=True))
tests.append(raw("claim_twice_fails", market() + [add_liq(3), buy(4), claim(5), claim(6, name="sh2")], should_fail=True))

# selling: sell everything that was just bought, then claim the credits
SELL = [f"let (left, f6): ({SHARE}, Final) = {P}::sell(sh, 21field, 2field, {YES_OUT}u64, 0u64);"]
tests.append(raw("sell_then_claim_credits",
                 market() + [add_liq(3), buy(4), claim(5)] + SELL +
                 [f"let (paid, f7): ({CREDITS}, Final) = {P}::claim_credits(21field, 2field, {SELL_OUT}u64);"],
                 f"            assert_eq({M}.collateral, {LIQ + PAY - SELL_OUT}u64);\n"
                 f"            assert_eq({M}.yes_pool, {YES_POOL + YES_OUT - SELL_OUT}u64);\n"
                 f"            assert_eq({M}.no_pool, {NO_POOL - SELL_OUT}u64);\n"
                 f"            assert(!{P}::swap_outputs.contains(2field));\n"))
tests.append(raw("sell_too_many_fails",
                 market() + [add_liq(3), buy(4), claim(5),
                             f"let (left, f6): ({SHARE}, Final) = {P}::sell(sh, 21field, 2field, {YES_OUT + 1}u64, 0u64);"],
                 should_fail=True))
tests.append(raw("sell_min_out_fails",
                 market() + [add_liq(3), buy(4), claim(5),
                             f"let (left, f6): ({SHARE}, Final) = {P}::sell(sh, 21field, 2field, {YES_OUT}u64, {SELL_OUT + 1}u64);"],
                 should_fail=True))
tests.append(raw("claim_credits_too_much_fails",
                 market() + [add_liq(3), buy(4), claim(5)] + SELL +
                 [f"let (paid, f7): ({CREDITS}, Final) = {P}::claim_credits(21field, 2field, {SELL_OUT + 1}u64);"],
                 should_fail=True))

# leaving the pool: all LP shares become owed YES and NO; pairs are paid as credits
PAIRS = min(YES_POOL, NO_POOL)
OUT = [f"let (nft_a, f5): ({NFT}, Final) = {P}::remove_liquidity(nft, {LIQ}u64);",
       f"let (nft_b, yes_left, no_left, paid, f6): ({NFT}, {SHARE}, {SHARE}, {CREDITS}, Final) = "
       f"{P}::collect(nft_a, 0u64, {NO_POOL - PAIRS}u64, {PAIRS}u64);"]
tests.append(raw("remove_and_collect", [ME] + market() + [add_liq(3), buy(4)] + OUT,
                 f"            assert_eq({M}.yes_pool, 0u64);\n"
                 f"            assert_eq({M}.no_pool, 0u64);\n"
                 f"            assert_eq({M}.lp_supply, 0u64);\n"
                 f"            assert_eq({M}.collateral, {LIQ + PAY - PAIRS}u64);\n"
                 f"            let p: {P}::Position = {P}::positions.get({PID});\n"
                 f"            assert_eq(p.lp, 0u64);\n"
                 f"            assert_eq(p.owed_yes, 0u64);\n"
                 f"            assert_eq(p.owed_no, 0u64);\n"))
tests.append(raw("remove_too_much_fails",
                 market() + [add_liq(3), f"let (nft_a, f4): ({NFT}, Final) = {P}::remove_liquidity(nft, {LIQ + 1}u64);"],
                 should_fail=True))
tests.append(raw("collect_too_much_fails",
                 market() + [add_liq(3), buy(4), OUT[0],
                             f"let (nft_b, yes_left, no_left, paid, f6): ({NFT}, {SHARE}, {SHARE}, {CREDITS}, Final) = "
                             f"{P}::collect(nft_a, 0u64, {NO_POOL - PAIRS + 1}u64, {PAIRS}u64);"],
                 should_fail=True))

# shares
tests.append(raw("merge_pays_one_per_pair",
                 market() + [add_liq(3), buy(4), claim(5), buy(6, factor=13, nonce=3, side=2),
                             claim(7, factor=13, nonce=3, side=2, amount=buy_out(NO_POOL, YES_POOL, PAY), name="sh_no"),
                             f"let (y, n, paid, f8): ({SHARE}, {SHARE}, {CREDITS}, Final) = {P}::merge(sh, sh_no, {5 * ONE}u64);"],
                 f"            assert_eq({M}.collateral, {LIQ + 2 * PAY - 5 * ONE}u64);\n"))
tests.append(raw("merge_same_side_fails",
                 market() + [add_liq(3), buy(4), claim(5), buy(6, factor=13, nonce=3),
                             claim(7, factor=13, nonce=3, amount=buy_out(YES_POOL, NO_POOL, PAY), name="sh2"),
                             f"let (y, n, paid, f8): ({SHARE}, {SHARE}, {CREDITS}, Final) = {P}::merge(sh, sh2, {ONE}u64);"],
                 should_fail=True))
tests.append(raw("redeem_open_market_fails",
                 market() + [add_liq(3), buy(4), claim(5),
                             f"let (paid, f6): ({CREDITS}, Final) = {P}::redeem(sh, {YES_OUT}u64);"],
                 should_fail=True))

# --- pure helpers ----------------------------------------------------------------
# The blinded address vector was checked against @provablehq/aleo-wallet-algorithms
# (deriveBlindedAddress), which is what Shield uses to issue and recover the factor.
plain = [
    f"""    @test
    fn quotes_match_reference() {{
        assert_eq({P}::quote_buy({LIQ}u64, {LIQ}u64, {PAY}u64), {YES_OUT}u64);
        assert_eq({P}::quote_sell({LIQ}u64, {LIQ}u64, {PAY}u64), {sell_net(LIQ, LIQ, PAY)}u64);
        assert_eq({P}::quote_buy({25 * ONE}u64, {100 * ONE}u64, {3 * ONE}u64), {buy_out(25 * ONE, 100 * ONE, 3 * ONE)}u64);
        assert_eq({P}::quote_sell({100 * ONE}u64, {25 * ONE}u64, {7 * ONE}u64), {sell_net(100 * ONE, 25 * ONE, 7 * ONE)}u64);
        assert_eq({P}::quote_sell({YES_POOL}u64, {NO_POOL}u64, {YES_OUT}u64), {SELL_OUT}u64);
    }}
""",
    f"""    @test
    fn blinded_address_matches_shield() {{
        assert_eq({P}::blinded_address_for(aleo1rhgdu77hgyqd3xjj8ucu3jj9r2krwz6mnzyd80gncr5fxcwlh5rsvzp9px, 123field),
            aleo1da5v9x04tzddyrz2gmcxnvg8gckrjmwwvn000tpghe6t4a4mvq8qm8att3);
    }}
""",
    f"""    @test
    fn join_shares_adds_amounts() -> Final {{
{chr(10).join("        " + l for l in market() + [add_liq(3), buy(4), claim(5), buy(6, factor=13, nonce=3), claim(7, factor=13, nonce=3, amount=buy_out(YES_POOL, NO_POOL, PAY), name="sh2")])}
        let both: {SHARE} = {P}::join_shares(sh, sh2);
        let (left, f8): ({SHARE}, Final) = {P}::sell(both, 21field, 2field, {YES_OUT + buy_out(YES_POOL, NO_POOL, PAY)}u64, 0u64);
        return final {{
            f0.run();
            f1.run();
            f2.run();
            f3.run();
            f4.run();
            f5.run();
            f6.run();
            f7.run();
            f8.run();
        }};
    }}
""",
    f"""    @test
    fn verify_only_valid_sig() {{
        {P}::verify_only({R} {REG_A}, {SIG_A}, {VERIFIER});
    }}
""",
    f"""    @test
    @should_fail
    fn verify_only_tampered_fails() {{
        {P}::verify_only({R} {reg(1, close=FAR + 1)}, {SIG_A}, {VERIFIER});
    }}
""",
]


# --- market types: baseline/final details, carousel and gate-change markets --------
D = f"{P}::FlightDetails"


def det(fk, stage, gate=0, carousel=0):
    return (f"{{ version: 1u8, flight_key: {fk}field, stage: {stage}u8, gate: {gate}u32, "
            f"carousel: {carousel}u8 }}")


REG_DEP = reg(2, kind=2)            # flight 2 is a departure
SIG_DEP = sign(VERIFIER_PK, REG_DEP)
BASE_DEP = det(2, 1, gate=2005)     # baseline: gate B5
SIG_BASE_DEP = sign(VERIFIER_PK, BASE_DEP)
FINAL_DEP = det(2, 2, gate=2007)    # final: gate B7
SIG_FINAL_DEP = sign(VERIFIER_PK, FINAL_DEP)
BASE_OTHER = sign(OTHER_PK, BASE_DEP)
MT = f"{P}::market_types.get(0u64)"


def dep(k, baseline=True):
    calls = [k.init(), k.register(REG_DEP, SIG_DEP)]
    if baseline:
        calls.append(k.call("register_baseline", f"{D} {BASE_DEP}", SIG_BASE_DEP, VERIFIER))
    return calls


type_tests = []
k = c(); type_tests.append(t("baseline_after_registration", dep(k),
                             f"            assert_eq({P}::baselines.get(2field).gate, 2005u32);\n"))
k = c(); type_tests.append(t("baseline_twice_fails",
                             dep(k) + [k.call("register_baseline", f"{D} {BASE_DEP}", SIG_BASE_DEP, VERIFIER)],
                             should_fail=True))
k = c(); type_tests.append(t("baseline_unregistered_fails",
                             [k.init(), k.call("register_baseline", f"{D} {BASE_DEP}", SIG_BASE_DEP, VERIFIER)],
                             should_fail=True))
k = c(); type_tests.append(t("baseline_final_stage_fails",
                             dep(k, baseline=False) + [k.call("register_baseline", f"{D} {FINAL_DEP}", SIG_FINAL_DEP, VERIFIER)],
                             should_fail=True))
k = c(); type_tests.append(t("baseline_other_signer_fails",
                             dep(k, baseline=False) + [k.call("register_baseline", f"{D} {BASE_DEP}", BASE_OTHER, OTHER)],
                             should_fail=True))
k = c(); type_tests.append(t("details_before_result_fails",
                             dep(k) + [k.call("resolve_details", f"{D} {FINAL_DEP}", SIG_FINAL_DEP, VERIFIER)],
                             should_fail=True))
k = c(); type_tests.append(t("baseline_as_details_fails",
                             dep(k) + [k.call("resolve_details", f"{D} {BASE_DEP}", SIG_BASE_DEP, VERIFIER)],
                             should_fail=True))
k = c(); type_tests.append(t("gate_market_on_departure",
                             dep(k) + [k.call("create_typed_market", "2field", "3u8", "0u32")],
                             f"            assert_eq({MT}.kind, 3u8);\n"
                             f"            assert_eq({MT}.param, 0u32);\n"
                             f"            assert_eq({M}.threshold_minutes, 0u32);\n"
                             f"            assert_eq({M}.state, 0u8);\n"))
k = c(); type_tests.append(t("gate_market_needs_baseline",
                             dep(k, baseline=False) + [k.call("create_typed_market", "2field", "3u8", "0u32")],
                             should_fail=True))
k = c(); type_tests.append(t("gate_market_on_arrival_fails",
                             [k.init(), k.register(REG_A, SIG_A), k.call("create_typed_market", "1field", "3u8", "0u32")],
                             should_fail=True))
k = c(); type_tests.append(t("gate_param_nonzero_fails",
                             dep(k) + [k.call("create_typed_market", "2field", "3u8", "1u32")], should_fail=True))
k = c(); type_tests.append(t("carousel_market_on_arrival",
                             [k.init(), k.register(REG_A, SIG_A), k.call("create_typed_market", "1field", "2u8", "4u32")],
                             f"            assert_eq({MT}.kind, 2u8);\n"
                             f"            assert_eq({MT}.param, 4u32);\n"))
k = c(); type_tests.append(t("carousel_on_departure_fails",
                             dep(k) + [k.call("create_typed_market", "2field", "2u8", "4u32")], should_fail=True))
k = c(); type_tests.append(t("carousel_out_of_range_fails",
                             [k.init(), k.register(REG_A, SIG_A), k.call("create_typed_market", "1field", "2u8", "11u32")],
                             should_fail=True))
k = c(); type_tests.append(t("carousel_zero_fails",
                             [k.init(), k.register(REG_A, SIG_A), k.call("create_typed_market", "1field", "2u8", "0u32")],
                             should_fail=True))
k = c(); type_tests.append(t("typed_market_twice_fails",
                             [k.init(), k.register(REG_A, SIG_A), k.call("create_typed_market", "1field", "2u8", "4u32"),
                              k.call("create_typed_market", "1field", "2u8", "4u32")], should_fail=True))
k = c(); type_tests.append(t("kinds_share_a_flight",
                             [k.init(), k.register(REG_A, SIG_A), k.call("create_market", "1field", "30u32"),
                              k.call("create_typed_market", "1field", "2u8", "4u32"),
                              k.call("create_typed_market", "1field", "2u8", "1u32")],
                             f"            assert_eq({P}::market_count.get(0u8), 3u64);\n"
                             f"            assert(!{P}::market_types.contains(0u64));\n"
                             f"            assert_eq({P}::market_types.get(2u64).param, 1u32);\n"))
type_tests.append(raw("typed_market_trades", [
    f"let f0: Final = {P}::init({VERIFIER}, {VERIFIER});",
    f"let f1: Final = {P}::register_flight({R} {REG_A},\n            {SIG_A},\n            {VERIFIER});",
    f"let f2: Final = {P}::create_typed_market(1field, 2u8, 4u32);",
    add_liq(3),
    buy(4),
], f"            assert_eq({M}.yes_pool, {YES_POOL}u64);\n"
   f"            assert_eq({M}.no_pool, {NO_POOL}u64);\n"
   f"            assert_eq({M}.collateral, {LIQ + PAY}u64);\n"))


def write(program, body):
    src = ("// GENERATED by tests/gen_tests.py — edit the generator, not this file.\n"
           f"import credits.aleo;\nimport {P};\n\nprogram {program}.aleo {{\n"
           + "\n".join(body)
           + "\n    @noupgrade\n    constructor() {}\n}\n")
    Path(__file__).with_name(f"{program}.leo").write_text(src)


# Leo caps a program at 31 entry points, so the suite is split across programs.
write("test_flight_markets", feed_tests + plain)
write("test_markets", tests[:16])
write("test_markets_trading", tests[16:])
write("test_market_types", type_tests)
print(f"wrote {len(feed_tests) + len(plain) + len(tests) + len(type_tests)} tests")
