import {createServer} from "node:http";
import {readFile} from "node:fs/promises";

const port = Number(process.env.PORT || 4173);
const source = "https://api.adsb.lol/v2/point/29.9934/-90.258/125";
const cacheTtl = 180000;
const files = new Map([
  ["/", ["index.html", "text/html"]],
  ["/index.html", ["index.html", "text/html"]],
  ["/runway.css", ["runway.css", "text/css"]],
  ["/runway.js", ["runway.js", "text/javascript"]],
  ["/flight-map-data.js", ["flight-map-data.js", "text/javascript"]],
  ["/runway.svg", ["runway.svg", "image/svg+xml"]]
]);
let snapshot;
let pending;
let retryAt = 0;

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
  const path = new URL(req.url, "http://localhost").pathname;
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
