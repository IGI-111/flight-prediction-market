import assert from "node:assert/strict";
import test from "node:test";
import {
  OPEN, SETTLED_NO, SETTLED_YES, SIDE_NO, SIDE_YES, VOID, buyOut, exitPlan, fromMicro, isqrt, member, parseMarket,
  parseSwapOutput, quoteBuy, quoteSell, randomField, redeemValue, sellNet, toMicro, withSlippage, yesPrice,
} from "./runway-chain-math.mjs";

const credits = (n) => BigInt(n) * 1_000_000n;

// The same vectors as contracts/flight_markets/tests (quotes_match_reference) and the devnode run.
test("quotes equal the contract's", () => {
  assert.equal(buyOut(credits(100), credits(100), credits(10)), 18_725_318n);
  assert.equal(sellNet(credits(100), credits(100), credits(10)), 4_777_577n);
  assert.equal(buyOut(credits(100), credits(25), credits(10)), 37_960_919n);
  assert.equal(sellNet(77_039_081n, 32_870_964n, 10_000_000n), 2_750_872n);
  assert.equal(buyOut(110_000_000n, 91_274_682n, credits(5)), 10_504_385n);
  assert.equal(sellNet(96_274_682n, 104_495_615n, 5_000_000n), 2_519_837n);
});

test("a round trip never pays more than it cost", () => {
  for (const [yes, no, pay] of [[100, 100, 10], [25, 100, 3], [100, 25, 40], [7, 900, 1]]) {
    const out = buyOut(credits(yes), credits(no), credits(pay));
    const back = sellNet(credits(yes) + credits(pay) - out, credits(no) + credits(pay), out);
    assert.ok(back < credits(pay), `${yes}/${no}/${pay}: ${back}`);
    assert.ok(back > credits(pay) * 9n / 10n, `${yes}/${no}/${pay}: ${back}`);
  }
});

test("isqrt is the floor of the square root", () => {
  for (const value of [0n, 1n, 2n, 3n, 4n, 15n, 16n, 17n, 10n ** 30n, 10n ** 30n + 1n, (1n << 126n) - 1n]) {
    const root = isqrt(value);
    assert.ok(root * root <= value && (root + 1n) * (root + 1n) > value, String(value));
  }
});

test("market helpers", () => {
  const market = {yes_pool:credits(100), no_pool:credits(25), state:OPEN};
  assert.equal(yesPrice(market), 0.2);
  assert.equal(yesPrice({yes_pool:0n, no_pool:0n}), null);
  assert.equal(quoteBuy(market, SIDE_YES, credits(10)), 37_960_919n);
  assert.equal(quoteBuy({yes_pool:0n, no_pool:0n}, SIDE_YES, credits(10)), 0n);
  assert.equal(quoteSell(market, SIDE_NO, 0n), 0n);
  assert.equal(withSlippage(1000n), 980n);
});

test("redemption and liquidity exit", () => {
  assert.equal(redeemValue(SETTLED_YES, SIDE_YES, 7n), 7n);
  assert.equal(redeemValue(SETTLED_YES, SIDE_NO, 7n), 0n);
  assert.equal(redeemValue(SETTLED_NO, SIDE_NO, 7n), 7n);
  assert.equal(redeemValue(VOID, SIDE_NO, 7n), 3n);
  assert.deepEqual(exitPlan(97n, 102n, SETTLED_NO), {pairs:97n, yesLeft:0n, noLeft:5n, redeemYes:0n, redeemNo:5n});
  assert.deepEqual(exitPlan(110n, 90n, VOID), {pairs:90n, yesLeft:20n, noLeft:0n, redeemYes:10n, redeemNo:0n});
  assert.deepEqual(exitPlan(110n, 90n, OPEN), {pairs:90n, yesLeft:20n, noLeft:0n, redeemYes:0n, redeemNo:0n});
});

test("plaintext parsing", () => {
  const market = "{\n  flight_key: 12field,\n  threshold_minutes: 30u32,\n  yes_pool: 77039081u64,\n  no_pool: 32870964u64,\n  state: 0u8,\n  creator: aleo1abc,\n  lp_supply: 100000000u64,\n  collateral: 115000000u64\n}";
  assert.deepEqual(parseMarket(market), {flight_key:"12", threshold_minutes:30, yes_pool:77_039_081n, no_pool:32_870_964n, state:0, lp_supply:100_000_000n, collateral:115_000_000n});
  assert.deepEqual(parseSwapOutput("{ blinded: aleo1xyz, kind: 2u8, market_id: 4u64, side: 1u8, amount: 2750872u64 }"),
    {blinded:"aleo1xyz", kind:2, market_id:4, side:1, amount:2_750_872n});
  assert.equal(member("{\n  owner: aleo1abc.private,\n  amount: 9u64.private,\n  _nonce: 3group.public\n}", "amount"), "9");
  assert.throws(() => member("{ a: 1u8 }", "b"));
});

test("amount formatting", () => {
  assert.equal(toMicro("12.5"), 12_500_000n);
  assert.equal(toMicro("0.000001"), 1n);
  assert.equal(toMicro(" 3 "), 3_000_000n);
  for (const bad of ["", "0", "-1", "1.2345678", "1e3", "abc", "1,5"]) assert.equal(toMicro(bad), null, bad);
  assert.equal(fromMicro(12_500_000n), "12.5");
  assert.equal(fromMicro(18_725_318n), "18.73");
  assert.equal(fromMicro(1_234_567_890_000n), "1,234,567.89");
  assert.equal(fromMicro(4_999n, 4), "0.005");
  assert.equal(fromMicro(0n), "0");
});

test("random field literals are in range", () => {
  assert.equal(randomField(new Uint8Array(30)), "0field");
  assert.equal(randomField(new Uint8Array(30).fill(255)), (2n ** 240n - 1n) + "field");
});

test("market kinds: carousel codes, questions and side names", async () => {
  const {carouselCode, carouselName, marketQuestion, sideNames, MARKET_CAROUSEL, MARKET_GATE} = await import("./runway-chain-math.mjs");
  assert.equal(carouselCode("4"), 4);
  assert.equal(carouselCode(" int "), 10);
  assert.equal(carouselCode(""), 0);
  assert.equal(carouselCode("12"), 0);
  assert.equal(carouselName(10), "INT");
  assert.equal(marketQuestion({threshold_minutes: 30}), "Late by 30+ min");
  assert.equal(marketQuestion({kind: MARKET_CAROUSEL, param: 10, threshold_minutes: 0}), "Bags on carousel INT");
  assert.equal(marketQuestion({kind: MARKET_GATE, param: 0, threshold_minutes: 0}), "Gate change before departure");
  assert.deepEqual(sideNames({kind: MARKET_CAROUSEL, param: 4}), {yes: "Carousel 4", no: "Other carousel"});
  assert.deepEqual(sideNames({kind: MARKET_GATE, param: 0}), {yes: "Gate changes", no: "Same gate"});
});
