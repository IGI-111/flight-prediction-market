import {createServer} from "node:http";
import {readFile} from "node:fs/promises";
import {fileURLToPath} from "node:url";
import {createMarketFeed} from "./runway-markets.mjs";

const port = Number(process.env.PORT || 4173);
const source = "https://api.adsb.lol/v2/point/29.9934/-90.258/125";
const cacheTtl = 180000;
const apiKey = process.env.FLIGHTAWARE_API_KEY?.trim();
const pollSeconds = Number(process.env.RUNWAY_MARKET_POLL_SECONDS);
const pollMs = (Number.isFinite(pollSeconds) && pollSeconds >= 30 ? pollSeconds : 60) * 1000;
const markets = createMarketFeed({
  apiKey, pollMs, stateFile:process.env.RUNWAY_MARKET_STATE || fileURLToPath(new URL(".runway-market-state.json", import.meta.url))
});
if (apiKey) {
  markets.ensureCurrent();
  setInterval(() => markets.ensureCurrent(), pollMs).unref();
}
const files = new Map([
  ["/", ["index.html", "text/html"]],
  ["/index.html", ["index.html", "text/html"]],
  ["/runway.css", ["runway.css", "text/css"]],
  ["/runway.js", ["runway.js", "text/javascript"]],
  ["/chain.js", ["chain.js", "text/javascript"]],
  ["/runway-chain.js", ["runway-chain.js", "text/javascript"]],
  ["/runway-chain-math.mjs", ["runway-chain-math.mjs", "text/javascript"]],
  ["/flight-map-data.js", ["flight-map-data.js", "text/javascript"]],
  ["/runway.svg", ["runway.svg", "image/svg+xml"]]
]);
let snapshot;
let pending;
let retryAt = 0;

// On-chain mode: /chain/* is the publisher (flight board, registration, market mirror) and
// /chain/node/* is the Aleo node it uses, limited to the reads the page needs.
const publisher = (process.env.RUNWAY_PUBLISHER_URL || "http://127.0.0.1:4180").replace(/\/$/, "");
const publisherPaths = /^\/(api\/(config|flights(\/register|\/[0-9]+(\/evidence)?)?|markets(\/[0-9]+)?)|flights\/register)$/;
const nodePaths = /^\/[a-z]+\/(program\/[a-z0-9_]+\.aleo\/mapping\/[a-z_]+\/[a-z0-9]+|block\/height\/latest)$/;
let aleoEndpoint;

async function chainTarget(path, search) {
  if (path.startsWith("/node/")) {
    const rest = path.slice(5);
    if (!nodePaths.test(rest)) return null;
    if (!aleoEndpoint) {
      const config = await fetch(publisher + "/api/config", {signal:AbortSignal.timeout(8000)}).then((result) => result.json());
      aleoEndpoint = String(config.endpoint).replace(/\/$/, "");
    }
    return aleoEndpoint + rest;
  }
  return publisherPaths.test(path) ? publisher + path + search : null;
}

async function proxyChain(req, res, url) {
  const post = req.method === "POST";
  try {
    const target = await chainTarget(url.pathname.slice(6), url.search);
    if (!target || (post && !url.pathname.endsWith("/flights/register"))) {
      res.writeHead(target ? 405 : 404).end();
      return;
    }
    let body;
    if (post) {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 2048) { res.writeHead(413).end(); return; }
        chunks.push(chunk);
      }
      body = Buffer.concat(chunks);
    }
    const result = await fetch(target, {
      method:post ? "POST" : "GET", body, headers:post ? {"content-type":"application/json"} : undefined,
      signal:AbortSignal.timeout(20000)
    });
    res.writeHead(result.status, {"Content-Type":"application/json", "Cache-Control":"no-store"});
    res.end(req.method === "HEAD" ? undefined : await result.text());
  } catch {
    res.writeHead(502, {"Content-Type":"application/json"});
    res.end(JSON.stringify({error:"On-chain service unavailable"}));
  }
}

async function fetchAircraft() {
  const result = await fetch(source, {signal:AbortSignal.timeout(8500)});
  if (!result.ok) throw new Error(`adsb.lol returned ${result.status}`);
  const payload = await result.json();
  if (!Array.isArray(payload.ac)) throw new Error("adsb.lol did not return aircraft");
  snapshot = {aircraft:payload.ac.map((row) => ({
    hex:row.hex, flight:row.flight, lon:row.lon, lat:row.lat, alt_baro:row.alt_baro,
    dst:row.dst, dir:row.dir, track:row.track, seen_pos:row.seen_pos,
    baro_rate:row.baro_rate, geom_rate:row.geom_rate
  })), fetchedAt:Date.now()};
  return snapshot;
}

async function getAircraft() {
  if (snapshot && Date.now() - snapshot.fetchedAt < cacheTtl) return snapshot;
  if (Date.now() < retryAt) return snapshot ? {...snapshot, stale:true} : null;
  if (!pending) {
    pending = fetchAircraft().catch((error) => {
      console.warn(error.message);
      retryAt = Date.now() + 45000;
      return snapshot ? {...snapshot, stale:true} : null;
    }).finally(() => { pending = null; });
  }
  return pending;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const path = url.pathname;
  if (path.startsWith("/chain/") && ["GET", "HEAD", "POST"].includes(req.method)) {
    await proxyChain(req, res, url);
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, {Allow:"GET, HEAD"}).end();
    return;
  }
  if (path === "/api/arrivals") {
    const data = await getAircraft();
    res.writeHead(data ? 200 : 503, {"Content-Type":"application/json", "Cache-Control":"no-store"});
    res.end(req.method === "HEAD" ? undefined : JSON.stringify(data ?? {error:"Aircraft feed unavailable"}));
    return;
  }
  if (path === "/api/markets" || path === "/api/market-quote" || path === "/api/bundle-quote" || path === "/api/parlay-quote") {
    const query = url.searchParams;
    const type = query.get("type");
    const line = Number(query.get("line"));
    const closing = query.get("closing") === "1";
    const legs = query.getAll("leg");
    const picks = path === "/api/parlay-quote" ? legs.map((entry) => {
      const [key,type,threshold,side] = entry.split(":");
      return {key,type,threshold:Number(threshold),side};
    }) : [];
    const data = path === "/api/markets" ? await markets.snapshot() : path === "/api/market-quote" ?
      {price:await markets.quote(query.get("flight"),type,line)} : path === "/api/bundle-quote" ?
      {prices:await markets.bundleQuote(legs,query.get("airline"),type,line,query.get("side"),closing)} :
      {prices:await markets.parlayQuote(picks,closing)};
    res.writeHead(200, {"Content-Type":"application/json", "Cache-Control":"no-store"});
    res.end(req.method === "HEAD" ? undefined : JSON.stringify(data));
    return;
  }
  const file = files.get(path);
  if (!file) { res.writeHead(404).end(); return; }
  try {
    const contents = await readFile(new URL(file[0], import.meta.url));
    res.writeHead(200, {"Content-Type":file[1] + "; charset=utf-8", "Cache-Control":"no-cache"});
    res.end(req.method === "HEAD" ? undefined : contents);
  } catch {
    res.writeHead(500).end();
  }
});
server.listen(port, "127.0.0.1", () => console.log(`Runway preview http://127.0.0.1:${server.address().port}`));
