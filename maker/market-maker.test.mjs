import assert from "node:assert/strict";
import test from "node:test";
import {SETTLED_NO, SETTLED_YES, VOID, eligibleMarkets, exitPlan, expectedCarousel, initialYesBps, marketKey, member, readConfig} from "./market-maker.mjs";
import {MARKET_CAROUSEL, MARKET_DELAY, MARKET_GATE} from "../runway-chain-math.mjs";

test("opening price follows the delay estimate", () => {
  assert.equal(initialYesBps(null, 30), 1500);
  assert.equal(initialYesBps(0, 30), 1500);
  assert.equal(initialYesBps(15, 30), 4500);
  assert.equal(initialYesBps(30, 30), 7500);
  assert.equal(initialYesBps(240, 30), 9000);
  assert.equal(initialYesBps(-60, 30), 500);
});

test("eligible markets are upcoming, unopened and from the chosen airlines", () => {
  const now = 1_000_000;
  const flight = (over) => ({flight_key:"1", kind:1, airline:"DL", status:"on_time", scheduled_time:now + 3 * 3600, reg_status:null, markets:[], gate:"C8", bags:"", ...over});
  const flights = [
    flight({flight_key:"late", scheduled_time:now + 4 * 3600}),
    flight({flight_key:"soon", scheduled_time:now + 2 * 3600}),
    flight({flight_key:"too-soon", scheduled_time:now + 40 * 60}),
    flight({flight_key:"other-airline", airline:"WN"}),
    flight({flight_key:"landed", status:"arrived"}),
    flight({flight_key:"known"}),
    flight({flight_key:"has-market", markets:[{threshold_minutes:30}]}),
    flight({flight_key:"other-threshold", markets:[{threshold_minutes:60}], scheduled_time:now + 5 * 3600}),
    flight({flight_key:"failed", reg_status:"failed"}),
  ];
  const picked = eligibleMarkets(flights, {airlines:new Set(["DL"]), threshold:30, minLeadMin:45, known:new Set([marketKey("known", 1, 30)]), now});
  assert.deepEqual(picked.map((item) => item.flight.flight_key), ["soon", "late", "other-threshold"]);
  assert.ok(picked.every((item) => item.kind === MARKET_DELAY && item.param === 30));
});

test("carousel markets follow the feed, else the airline's usual carousel", () => {
  const now = 1_000_000;
  const flight = (over) => ({flight_key:"1", kind:1, airline:"DL", status:"on_time", scheduled_time:now + 3 * 3600, reg_status:null, markets:[], gate:"C8", bags:"", ...over});
  const flights = [
    flight({flight_key:"shown", bags:"4", scheduled_time:now + 2 * 3600}),
    flight({flight_key:"guess", scheduled_time:now + 5 * 3600}),
    flight({flight_key:"landed-dl", status:"arrived", bags:"1"}),
    flight({flight_key:"landed-dl-2", status:"arrived", bags:"1"}),
    flight({flight_key:"no-clue", airline:"UA"}),
    flight({flight_key:"has-it", bags:"INT", markets:[{kind:2, param:10, threshold_minutes:0}]}),
  ];
  assert.deepEqual(expectedCarousel(flights[1], flights), {carousel:1, shown:false});
  assert.deepEqual(expectedCarousel(flights[4], flights), {carousel:0, shown:false});
  const picked = eligibleMarkets(flights, {airlines:new Set(["DL", "UA"]), threshold:30, markets:new Set(["carousel"]), minLeadMin:45, known:new Set(), now});
  assert.deepEqual(picked.map((item) => [item.flight.flight_key, item.param, item.bps]), [["shown", 4, 8500], ["guess", 1, 6000]]);
  assert.ok(picked.every((item) => item.kind === MARKET_CAROUSEL));
});

test("gate markets go on departures that show a gate", () => {
  const now = 1_000_000;
  const departure = (over) => ({flight_key:"d", kind:2, airline:"UA", status:"on_time", scheduled_time:now + 3 * 3600, reg_status:null, markets:[], gate:"B5", bags:"", ...over});
  const flights = [
    departure({flight_key:"gate"}),
    departure({flight_key:"no-gate", gate:""}),
    departure({flight_key:"has-it", markets:[{kind:3, param:0, threshold_minutes:0}]}),
    {...departure({flight_key:"arrival"}), kind:1},
  ];
  const picked = eligibleMarkets(flights, {airlines:new Set(["UA"]), threshold:30, markets:new Set(["delay", "carousel", "gate"]), minLeadMin:45, known:new Set(), now});
  assert.deepEqual(picked.map((item) => [item.flight.flight_key, item.kind, item.bps]), [["gate", MARKET_GATE, 1000], ["arrival", MARKET_DELAY, 1500]]);
});

test("exit plan pays pairs as credits and redeems the winning leftover", () => {
  assert.deepEqual(exitPlan(97n, 102n, SETTLED_YES), {pairs:97n, yesLeft:0n, noLeft:5n, redeemYes:0n, redeemNo:0n});
  assert.deepEqual(exitPlan(97n, 102n, SETTLED_NO), {pairs:97n, yesLeft:0n, noLeft:5n, redeemYes:0n, redeemNo:5n});
  assert.deepEqual(exitPlan(110n, 90n, SETTLED_YES), {pairs:90n, yesLeft:20n, noLeft:0n, redeemYes:20n, redeemNo:0n});
  assert.deepEqual(exitPlan(110n, 90n, VOID), {pairs:90n, yesLeft:20n, noLeft:0n, redeemYes:10n, redeemNo:0n});
  assert.deepEqual(exitPlan(0n, 0n, SETTLED_YES), {pairs:0n, yesLeft:0n, noLeft:0n, redeemYes:0n, redeemNo:0n});
});

test("member reads struct and record plaintexts", () => {
  const record = "{\n  owner: aleo1abc.private,\n  position_id: 818field.private,\n  market_id: 3u64.private,\n  _nonce: 27group.public\n}";
  assert.equal(member(record, "position_id"), "818");
  assert.equal(member(record, "market_id"), "3");
  assert.equal(member("{ market_id: 0u64, lp: 0u64, owed_yes: 84288209u64, owed_no: 105120092u64 }", "owed_no"), "105120092");
  assert.equal(member("{\n  flight_key: 12field,\n  threshold_minutes: 30u32,\n  state: 1u8\n}", "flight_key"), "12");
  assert.throws(() => member("{ a: 1u8 }", "b"));
});

test("config has usable defaults", () => {
  const config = readConfig({MAKER_PRIVATE_KEY:"key", MAKER_AIRLINES:"dl, wn"});
  assert.equal(config.liquidity, 5_000_000, "5 USDCx per market");
  assert.equal(readConfig({MAKER_LIQUIDITY:"7.5"}).liquidity, 7_500_000);
  assert.equal(config.threshold, 30);
  assert.deepEqual([...config.airlines], ["DL", "WN"]);
  assert.deepEqual([...config.markets], ["delay", "carousel", "gate"]);
  assert.deepEqual([...readConfig({MAKER_MARKETS:"Gate"}).markets], ["gate"]);
  assert.throws(() => readConfig({MAKER_MAX_OPEN:"many"}));
});
