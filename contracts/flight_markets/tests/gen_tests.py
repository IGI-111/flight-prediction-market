#!/usr/bin/env python3
"""Regenerates test_flight_markets.leo with fresh signatures.

Leo tests can't sign, so signatures are produced here with `leo account sign`
(throwaway keys, deterministic seeds 4242 / 777) and baked into the test file.
Run from contracts/flight_markets inside the nix shell:  python3 tests/gen_tests.py

The test VM sits near genesis and can't advance blocks inside a test, so anything
that needs block.height >= close_height (successful resolve, settle, claim, void)
is covered by scripts/e2e-devnode.sh instead.
"""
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

feed_tests, tests = tests, []

# --- stub markets ---------------------------------------------------------------
k = c(); tests.append(t("faucet_credits", [k.call("faucet"), k.call("faucet")],
                        f"            assert_eq({P}::balances.get({TEST_PROGRAM}), 2000u64);\n"))
k = c(); tests.append(t("faucet_over_max_fails", [k.call("faucet") for _ in range(11)], should_fail=True))

k = c(); tests.append(t("create_market_ok",
                        [k.init(), k.register(REG_A, SIG_A), k.call("create_market", "1field", "30u32"),
                         k.call("create_market", "1field", "60u32")],
                        f"            assert_eq({P}::market_count.get(0u8), 2u64);\n"
                        f"            assert_eq({P}::markets.get(0u64).threshold_minutes, 30u32);\n"
                        f"            assert_eq({P}::markets.get(1u64).threshold_minutes, 60u32);\n"
                        f"            assert_eq({P}::markets.get(1u64).state, 0u8);\n"))
k = c(); tests.append(t("create_market_bad_thresh_fails",
                        [k.init(), k.register(REG_A, SIG_A), k.call("create_market", "1field", "20u32")],
                        should_fail=True))
k = c(); tests.append(t("create_market_dup_fails",
                        [k.init(), k.register(REG_A, SIG_A), k.call("create_market", "1field", "30u32"),
                         k.call("create_market", "1field", "30u32")], should_fail=True))
k = c(); tests.append(t("create_market_unreg_fails",
                        [k.init(), k.call("create_market", "1field", "30u32")], should_fail=True))

POS = f"BHP256::hash_to_field({P}::PositionKey {{ market_id: 0u64, bettor: {TEST_PROGRAM} }})"
k = c(); tests.append(t("bet_updates_pools_and_position",
                        [k.init(), k.register(REG_A, SIG_A), k.call("create_market", "1field", "30u32"),
                         k.call("faucet"), k.call("place_bet", "0u64", "1u8", "100u64"),
                         k.call("place_bet", "0u64", "2u8", "50u64"), k.call("place_bet", "0u64", "1u8", "25u64")],
                        f"            assert_eq({P}::markets.get(0u64).yes_pool, 125u64);\n"
                        f"            assert_eq({P}::markets.get(0u64).no_pool, 50u64);\n"
                        f"            assert_eq({P}::balances.get({TEST_PROGRAM}), 825u64);\n"
                        f"            let p: {P}::Position = {P}::positions.get({POS});\n"
                        f"            assert_eq(p.yes_amount, 125u64);\n"
                        f"            assert_eq(p.no_amount, 50u64);\n"
                        f"            assert(!p.claimed);\n"))
k = c(); tests.append(t("bet_insufficient_fails",
                        [k.init(), k.register(REG_A, SIG_A), k.call("create_market", "1field", "30u32"),
                         k.call("faucet"), k.call("place_bet", "0u64", "1u8", "1001u64")], should_fail=True))
k = c(); tests.append(t("bet_bad_side_fails",
                        [k.init(), k.register(REG_A, SIG_A), k.call("create_market", "1field", "30u32"),
                         k.call("faucet"), k.call("place_bet", "0u64", "3u8", "10u64")], should_fail=True))
k = c(); tests.append(t("bet_no_market_fails",
                        [k.call("faucet"), k.call("place_bet", "5u64", "1u8", "10u64")], should_fail=True))
k = c(); tests.append(t("settle_without_result_fails",
                        [k.init(), k.register(REG_A, SIG_A), k.call("create_market", "1field", "30u32"),
                         k.call("settle_market", "0u64")], should_fail=True))
k = c(); tests.append(t("void_before_deadline_fails",
                        [k.init(), k.register(REG_A, SIG_A), k.call("create_market", "1field", "30u32"),
                         k.call("void_market", "0u64")], should_fail=True))
k = c(); tests.append(t("claim_open_market_fails",
                        [k.init(), k.register(REG_A, SIG_A), k.call("create_market", "1field", "30u32"),
                         k.call("faucet"), k.call("place_bet", "0u64", "1u8", "10u64"),
                         k.call("claim", "0u64")], should_fail=True))

# --- pure helpers: payout maths (docs/01 §8 #14) and verify_only -----------------
plain = [
    f"""    @test
    fn payout_math_matches_spec() {{
        // YES 300 (A 100, B 200), NO 700, fee 2% of 700 = 14.
        assert_eq({P}::quote_payout(100u64, 300u64, 700u64), 328u64);
        assert_eq({P}::quote_payout(200u64, 300u64, 700u64), 657u64);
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

def write(program, body):
    src = ("// GENERATED by tests/gen_tests.py — edit the generator, not this file.\n"
           f"import {P};\n\nprogram {program}.aleo {{\n"
           + "\n".join(body)
           + "\n    @noupgrade\n    constructor() {}\n}\n")
    Path(__file__).with_name(f"{program}.leo").write_text(src)


# Leo caps a program at 31 entry points, so the suite is split in two programs.
write("test_flight_markets", feed_tests + plain)
write("test_markets", tests)
print(f"wrote {len(feed_tests) + len(plain) + len(tests)} tests")
