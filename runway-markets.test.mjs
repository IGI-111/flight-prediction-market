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

test("bundle entry quotes require every eligible flight of one airline", async () => {
  const second = {...incoming, fa_flight_id:"DAL700-1765821600-airline-0002", ident_icao:"DAL700"};
  const third = {...incoming, fa_flight_id:"DAL701-1765821600-airline-0003", ident_icao:"DAL701"};
  const united = {...incoming, fa_flight_id:"UAL610-1765821600-airline-0004", ident_icao:"UAL610"};
  const quotes = createMarketFeed({
    apiKey:"fixture", clock:() => start,
    fetcher:async () => Response.json({scheduled_arrivals:[incoming,second,third,united],arrivals:[]})
  });
  const dal = [key,second.fa_flight_id,third.fa_flight_id];
  const over = await quotes.quote(key,"late",30);
  assert.deepEqual(await quotes.bundleQuote(dal,"delta","late",30,"over",false),[over,over,over]);
  assert.deepEqual(await quotes.bundleQuote(dal,"delta","late",30,"under",false),[100-over,100-over,100-over]);
  assert.equal(await quotes.bundleQuote(dal.slice(0,2),"delta","late",30,"over",false),null);
  assert.equal(await quotes.bundleQuote([key,key],"delta","late",30,"over",false),null);
  assert.equal(await quotes.bundleQuote([key,united.fa_flight_id],"delta","late",30,"over",false),null);
});

test("bundle exit keeps winning landed legs at 100% and pauses when an open leg is unquoted", async () => {
  let now = start;
  const second = {
    ...incoming, fa_flight_id:"DAL700-1765821600-airline-0002", ident_icao:"DAL700",
    scheduled_on:iso(start + 135 * minute), estimated_on:iso(start + 165 * minute)
  };
  let data = {scheduled_arrivals:[incoming,second],arrivals:[]};
  const quotes = createMarketFeed({apiKey:"fixture",clock:() => now,fetcher:async () => Response.json(data)});
  await quotes.snapshot();
  const keys = [key,second.fa_flight_id];
  now += 80 * minute;
  data = {scheduled_arrivals:[second],arrivals:[{...incoming,actual_on:iso(now)}]};
  const secondQuote = await quotes.quote(second.fa_flight_id,"late",30);
  assert.deepEqual(await quotes.bundleQuote(keys,"delta","late",30,"over",true),[100,secondQuote]);
  assert.equal(await quotes.bundleQuote(keys,"delta","late",30,"under",true),null);
  assert.equal(await quotes.bundleQuote(keys,"delta","late",30,"over",false),null);
  now += minute;
  data = {scheduled_arrivals:[],arrivals:[]};
  assert.equal(await quotes.bundleQuote(keys,"delta","late",30,"over",true),null);
});

test("a custom parlay verifies different outcomes across airlines with one pick per flight", async () => {
  const united = {...incoming, fa_flight_id:"UAL610-1765821600-airline-0004", ident_icao:"UAL610"};
  const american = {...incoming, fa_flight_id:"AAL1834-1765821600-airline-0005", ident_icao:"AAL1834"};
  const feed = createMarketFeed({
    apiKey:"fixture", clock:() => start,
    fetcher:async () => Response.json({scheduled_arrivals:[incoming,united,american],arrivals:[]})
  });
  const first = {key,type:"late",threshold:15,side:"over"};
  const second = {key:united.fa_flight_id,type:"early",threshold:30,side:"under"};
  const third = {key:american.fa_flight_id,type:"ontime",threshold:30,side:"over"};
  const expected = [
    await feed.quote(first.key,first.type,first.threshold),
    100 - await feed.quote(second.key,second.type,second.threshold),
    await feed.quote(third.key,third.type,third.threshold)
  ];
  assert.deepEqual(await feed.parlayQuote([first,second,third],false),expected);
  assert.equal(await feed.parlayQuote([first,{...first,side:"under"}],false),null);
  assert.equal(await feed.parlayQuote([first,{...second,threshold:17}],false),null);
});
