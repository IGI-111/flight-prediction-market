import {readFile, rename, writeFile} from "node:fs/promises";

const minute = 60000;
const day = 1440 * minute;
const carriers = {DAL:["delta","DL"], UAL:["united","UA"], AAL:["american","AA"]};
const flightAware = "https://aeroapi.flightaware.com/aeroapi";
const closeBuffer = 3 * minute;
const quoteLines = [15, 30, 60];
const quoteTypes = ["late", "early", "ontime"];

export function outcomeWins(type, threshold, delayMs) {
  const delayMinutes = delayMs / minute;
  if (type === "ontime") return Math.abs(delayMinutes) <= 5;
  return (type === "early" ? -delayMinutes : delayMinutes) > threshold;
}

export function priceMarket(flight, type, threshold, now) {
  const delay = (flight.estimatedOn - flight.scheduledOn) / minute;
  const remaining = (flight.estimatedOn - now) / minute;
  const spread = Math.max(4, Math.sqrt(Math.max(0, remaining)) * 1.45);
  const cdf = (minutes) => 1 / (1 + Math.exp((delay - minutes) / spread));
  const probability = type === "ontime" ? cdf(5) - cdf(-5) :
    type === "early" ? cdf(-threshold) : 1 - cdf(threshold);
  return Math.max(1, Math.min(99, Math.round(probability * 100)));
}

export function normalizeFlight(row, previous, now) {
  if (!row || typeof row !== "object") return null;
  const key = row.fa_flight_id;
  const callsign = row.ident_icao || row.ident;
  const code = typeof callsign === "string" ? callsign.match(/^(DAL|UAL|AAL)(\d{1,4})$/) : null;
  if (!code || typeof key !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(key)) return null;
  if (previous?.status === "landed" || previous?.status === "void") return previous;

  const atMsy = row.destination?.code_icao === "KMSY" || row.destination?.code_iata === "MSY";
  const origin = row.origin?.code_iata || row.origin?.code_icao;
  if (!previous && (!atMsy || row.cancelled || row.diverted)) return null;
  if (!previous && (typeof origin !== "string" || !/^[A-Z0-9]{3,4}$/.test(origin))) return null;

  const scheduledOn = previous?.scheduledOn ?? Date.parse(row.scheduled_on);
  const estimate = Date.parse(row.estimated_on);
  const actualOn = Date.parse(row.actual_on);
  const actualOff = Date.parse(row.actual_off);
  if (!Number.isFinite(scheduledOn)) return null;
  const validLanding = atMsy && Number.isFinite(actualOn) && actualOn <= now &&
    (!Number.isFinite(actualOff) || actualOff < actualOn);
  const status = validLanding ? "landed" : row.cancelled || row.diverted || (row.destination && !atMsy) ? "void" :
    Number.isFinite(actualOff) ? "airborne" : "scheduled";
  // An incomplete provider update must not replace a previous ETA or reopen a closed market.
  const estimatedOn = Number.isFinite(estimate) ? estimate : previous?.estimatedOn ?? null;
  const closeAt = Math.min(previous?.closeAt ?? Infinity, (estimatedOn ?? scheduledOn) - closeBuffer);
  const [airline, prefix] = carriers[code[1]];
  return {
    key, id:`${prefix} ${code[2]}`, callsign, airline, origin:previous?.origin ?? origin,
    scheduledOn, estimatedOn, closeAt, seenAt:now, status,
    actualOn:validLanding ? actualOn : null,
    finalizedAt:status === "landed" || status === "void" ? now : null
  };
}

function settlementFor(flight) {
  if (flight.status === "void") return {status:"void",delayMs:null};
  const delayMs = flight.actualOn - flight.scheduledOn;
  return {status:"landed",delayMs,overWins:{
    ontime:outcomeWins("ontime",0,delayMs),
    late:Object.fromEntries(quoteLines.map((line) => [line,outcomeWins("late",line,delayMs)])),
    early:Object.fromEntries(quoteLines.map((line) => [line,outcomeWins("early",line,delayMs)]))
  }};
}

export function createMarketFeed({apiKey, stateFile, pollMs = minute, fetcher = fetch, clock = Date.now}) {
  const store = new Map();
  let updatedAt = null;
  let retryAt = 0;
  let pending;
  let lastLookupAt = 0;
  const loaded = stateFile && apiKey ? readFile(stateFile, "utf8").then((text) => {
    for (const flight of JSON.parse(text)) store.set(flight.key, flight);
  }).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  }) : Promise.resolve();

  async function get(path) {
    const response = await fetcher(flightAware + path, {
      headers:{"x-apikey":apiKey}, signal:AbortSignal.timeout(7500)
    });
    if (!response.ok) throw new Error(`FlightAware status ${response.status}`);
    return response.json();
  }

  async function refresh() {
    await loaded;
    const now = clock();
    const params = new URLSearchParams({
      type:"Airline", max_pages:"2",
      start:new Date(now - 3 * 60 * minute).toISOString(),
      end:new Date(now + 7 * 60 * minute).toISOString()
    });
    const data = await get("/airports/KMSY/flights?" + params);
    if (!Array.isArray(data.scheduled_arrivals) || !Array.isArray(data.arrivals)) {
      throw new Error("FlightAware returned an invalid airport snapshot");
    }
    const next = new Map(store);
    function merge(row) {
      const flight = normalizeFlight(row, next.get(row?.fa_flight_id), now);
      if (flight) next.set(flight.key, flight);
    }
    for (const row of data.scheduled_arrivals) merge(row);
    for (const row of data.arrivals) merge(row);

    // Look up a missing flight once per refresh cycle at most, even when the airport result is paginated.
    const missing = [...next.values()].filter((flight) => !flight.finalizedAt && flight.seenAt !== now &&
      now >= flight.closeAt && now - flight.scheduledOn < 9 * day)
      .sort((a,b) => a.seenAt - b.seenAt)[0];
    if (missing && now - lastLookupAt >= 5 * minute) {
      lastLookupAt = now;
      try {
        const detail = await get("/flights/" + encodeURIComponent(missing.key) + "?max_pages=1");
        for (const row of detail.flights ?? []) if (row.fa_flight_id === missing.key) merge(row);
      } catch (error) {
        console.warn("Runway flight follow-up:", error.message);
      }
    }
    for (const flight of next.values()) {
      if (now - (flight.finalizedAt ?? flight.scheduledOn) > 30 * day) next.delete(flight.key);
    }
    if (stateFile) {
      const temporary = stateFile + ".tmp";
      await writeFile(temporary, JSON.stringify([...next.values()]), {mode:0o600});
      await rename(temporary, stateFile);
    }
    store.clear();
    for (const [key, flight] of next) store.set(key, flight);
    updatedAt = now;
    retryAt = 0;
  }

  async function ensureCurrent() {
    if (!apiKey || (updatedAt !== null && clock() - updatedAt < pollMs) || clock() < retryAt) return;
    if (!pending) {
      pending = refresh().catch((error) => {
        console.warn("Runway market feed:", error.message);
        retryAt = clock() + pollMs;
      }).finally(() => { pending = null; });
    }
    await pending;
  }

  function isTradable(flight, now) {
    return !!flight && retryAt === 0 && flight.seenAt === updatedAt && now - updatedAt < pollMs * 2 &&
      !flight.finalizedAt && flight.estimatedOn !== null && now < flight.closeAt;
  }

  async function snapshot() {
    await ensureCurrent();
    const now = clock();
    const fresh = retryAt === 0 && updatedAt !== null && now - updatedAt < pollMs * 2;
    const flights = [...store.values()];
    const visible = flights.filter((flight) => flight.finalizedAt ?
      now - (flight.actualOn ?? flight.finalizedAt) <= 2 * 60 * minute :
      flight.seenAt === updatedAt || now - flight.closeAt < 3 * 60 * minute);
    return {
      status:!apiKey ? "unconfigured" : fresh ? "live" : "stale",
      updatedAt,
      flights: visible.map((flight) => ({
        ...flight,
        tradable:isTradable(flight, now),
        prices:isTradable(flight, now) ? {
          ontime:priceMarket(flight,"ontime",0,updatedAt),
          late:Object.fromEntries(quoteLines.map((line) => [line,priceMarket(flight,"late",line,updatedAt)])),
          early:Object.fromEntries(quoteLines.map((line) => [line,priceMarket(flight,"early",line,updatedAt)]))
        } : null
      })),
      settlements:Object.fromEntries(flights.filter((flight) => flight.finalizedAt).map((flight) => [
        flight.key, settlementFor(flight)
      ]))
    };
  }

  async function quote(key, type, threshold) {
    if (!quoteTypes.includes(type) || (type !== "ontime" && !quoteLines.includes(threshold))) return null;
    await ensureCurrent();
    const flight = store.get(key);
    return isTradable(flight, clock()) ? priceMarket(flight,type,threshold,updatedAt) : null;
  }
  async function combinationQuote(picks, closing, airline) {
    const keys = picks.map((pick) => pick.key);
    if (keys.length < 2 || new Set(keys).size !== keys.length || picks.some(({type,threshold,side}) =>
      !quoteTypes.includes(type) || (type !== "ontime" && !quoteLines.includes(threshold)) ||
      (side !== "over" && side !== "under"))) return null;
    await ensureCurrent();
    const now = clock();
    const legs = keys.map((key) => store.get(key));
    if (legs.some((leg) => !leg || (airline && leg.airline !== airline))) return null;
    if (closing && !legs.some((leg) => isTradable(leg,now))) return null;
    if (!closing && airline) {
      const eligible = [...store.values()].filter((flight) => flight.airline === airline && isTradable(flight,now));
      if (eligible.length !== keys.length) return null;
    }
    const prices = legs.map((leg,index) => {
      const {type,threshold,side} = picks[index];
      if (isTradable(leg,now)) {
        const over = priceMarket(leg,type,threshold,updatedAt);
        return side === "over" ? over : 100 - over;
      }
      if (closing && leg.status === "landed" &&
          outcomeWins(type,threshold,leg.actualOn - leg.scheduledOn) === (side === "over")) return 100;
      return null;
    });
    return prices.some((price) => price === null) ? null : prices;
  }

  function bundleQuote(keys, airline, type, threshold, side, closing) {
    if (!Object.values(carriers).some(([name]) => name === airline)) return null;
    return combinationQuote(keys.map((key) => ({key,type,threshold,side})),closing,airline);
  }

  return {ensureCurrent, snapshot, quote, bundleQuote, parlayQuote:combinationQuote};
}
