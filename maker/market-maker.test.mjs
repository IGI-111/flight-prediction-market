import assert from "node:assert/strict";
import test from "node:test";
import {SETTLED_NO, SETTLED_YES, VOID, eligibleFlights, exitPlan, initialYesBps, member, readConfig} from "./market-maker.mjs";

test("opening price follows the delay estimate", () => {
  assert.equal(initialYesBps(null, 30), 1500);
  assert.equal(initialYesBps(0, 30), 1500);
  assert.equal(initialYesBps(15, 30), 4500);
  assert.equal(initialYesBps(30, 30), 7500);
  assert.equal(initialYesBps(240, 30), 9000);
  assert.equal(initialYesBps(-60, 30), 500);
});

test("eligible flights are upcoming, unopened and from the chosen airlines", () => {
  const now = 1_000_000;
  const flight = (over) => ({flight_key:"1", airline:"DL", status:"on_time", scheduled_time:now + 3 * 3600, reg_status:null, markets:[], ...over});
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
  const picked = eligibleFlights(flights, {airlines:new Set(["DL"]), threshold:30, minLeadMin:45, known:new Set(["known"]), now});
  assert.deepEqual(picked.map((item) => item.flight_key), ["soon", "late", "other-threshold"]);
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
  assert.equal(config.liquidity, 25_000_000);
  assert.equal(config.threshold, 30);
  assert.deepEqual([...config.airlines], ["DL", "WN"]);
  assert.throws(() => readConfig({MAKER_MAX_OPEN:"many"}));
});
