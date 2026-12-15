import assert from "node:assert/strict";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {createMarketFeed, normalizeFlight, outcomeWins} from "./runway-markets.mjs";

const minute = 60000;
const start = Date.parse("2026-12-15T18:00:00Z");
const iso = (time) => new Date(time).toISOString();
const incoming = {
  fa_flight_id:"DAL482-1765821600-airline-0001", ident_icao:"DAL482",
  origin:{code_iata:"ATL"}, destination:{code_icao:"KMSY"},
  scheduled_on:iso(start + 45 * minute), estimated_on:iso(start + 55 * minute),
  actual_off:iso(start - 15 * minute)
};
const key = incoming.fa_flight_id;

test("landing rules preserve fractional minutes and include the threshold on the under side", () => {
  assert.equal(outcomeWins("ontime",0,-5 * minute),true);
  assert.equal(outcomeWins("ontime",0,5 * minute + 1),false);
  assert.equal(outcomeWins("late",30,30 * minute),false);
  assert.equal(outcomeWins("late",30,30 * minute + 1),true);
  assert.equal(outcomeWins("early",15,-15 * minute),false);
  assert.equal(outcomeWins("early",15,-15 * minute - 1),true);
});

test("ETA changes reprice the same market, then touchdown closes and persists its result", async (t) => {
  let now = start;
  let response = {scheduled_arrivals:[incoming], arrivals:[]};
  const directory = await mkdtemp(join(tmpdir(),"runway-markets-"));
  t.after(() => rm(directory,{recursive:true,force:true}));
  const marketOptions = {
    apiKey:"fixture", stateFile:join(directory,"markets.json"), clock:() => now,
    fetcher:async () => Response.json(response)
  };
  const feed = createMarketFeed(marketOptions);
  const first = await feed.snapshot();
  assert.equal(first.flights[0].tradable,true);
  assert.equal(first.flights[0].status,"airborne");
  const before = await feed.quote(key,"late",30);
  assert.equal(before,first.flights[0].prices.late[30]);

  now += 2 * minute;
  response = {scheduled_arrivals:[{...incoming, scheduled_on:iso(start + 57 * minute), estimated_on:iso(start + 90 * minute)}], arrivals:[]};
  const delayed = await feed.snapshot();
  assert.equal(delayed.flights[0].scheduledOn,start + 45 * minute);
  assert.ok(delayed.flights[0].prices.late[30] > before);

  now = first.flights[0].closeAt;
  assert.equal(await feed.quote(key,"late",30),null);
  const gap = await feed.snapshot();
  assert.deepEqual(gap.settlements,{});

  now = start + 94 * minute;
  response = {scheduled_arrivals:[], arrivals:[{...incoming,actual_on:iso(start + 91 * minute)}]};
  const landed = await feed.snapshot();
  assert.equal(landed.settlements[key].status,"landed");
  assert.equal(landed.settlements[key].delayMs,46 * minute);
  assert.equal(landed.settlements[key].overWins.late[30],true);
  assert.equal(landed.settlements[key].overWins.ontime,false);
  assert.equal(landed.flights[0].tradable,false);
  assert.equal(await feed.quote(key,"late",30),null);
  now += minute;
  response = {scheduled_arrivals:[],arrivals:[]};
  assert.deepEqual((await createMarketFeed(marketOptions).snapshot()).settlements[key],landed.settlements[key]);
});

test("an upstream failure freezes quotes, and a cancelled flight returns a refund result", async () => {
  let now = start;
  let response = Response.json({scheduled_arrivals:[incoming],arrivals:[]});
  const feed = createMarketFeed({apiKey:"fixture",clock:() => now,fetcher:async () => response.clone()});
  assert.equal((await feed.snapshot()).status,"live");
  now += minute;
  response = new Response(null, {status:503});
  assert.equal((await feed.snapshot()).status,"stale");
  assert.equal(await feed.quote(key,"late",30),null);
  now += minute;
  response = Response.json({scheduled_arrivals:[{...incoming,cancelled:true}],arrivals:[]});
  const cancelled = await feed.snapshot();
  assert.deepEqual(cancelled.settlements[key],{status:"void",delayMs:null});
  assert.equal(cancelled.flights[0].tradable,false);
});

test("placeholder touchdown times and diverted destinations do not settle as MSY landings", () => {
  const original = normalizeFlight(incoming,null,start);
  const fake = normalizeFlight({...incoming,actual_on:incoming.actual_off},original,start);
  assert.equal(fake.status,"airborne");
  const diverted = normalizeFlight({...incoming,diverted:true,destination:{code_icao:"KIAH"},actual_on:iso(start)},original,start);
  assert.equal(diverted.status,"void");
  assert.equal(diverted.actualOn,null);
});

test("missing provider credentials keep live odds disabled", async () => {
  const feed = createMarketFeed({fetcher:async () => assert.fail("unexpected upstream request")});
  assert.equal((await feed.snapshot()).status,"unconfigured");
  assert.equal(await feed.quote(key,"late",30),null);
});
