// The page chrome around the on-chain markets (runway-chain.js): theme, clock, and the live
// ADS-B radar of aircraft around MSY, with the ones that have an open market highlighted.

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const icon = (name) => `<svg aria-hidden="true"><use href="#${name.startsWith("i-") ? name : "i-" + name}"/></svg>`;
const count = new Intl.NumberFormat("en-US");
const utc = (time) => new Date(time).toISOString().slice(11, 19) + " UTC";
const msY = [-90.258, 29.9934];
// Flights with an open market (from runway-chain.js), by every ICAO callsign they may fly
// under: the airline's own, or a regional operator's (PSA flies American Eagle as JIA5582
// for AA 5582). A regional callsign is linked only when it identifies one open market.
const operators = {
  DL:["DAL","EDV","SKW"], UA:["UAL","SKW","RPA","GJS","ASH"], AA:["AAL","ENY","PDT","JIA","SKW","RPA"],
  WN:["SWA"], B6:["JBU"], AS:["ASA","QXE"], NK:["NKS"], F9:["FFT"], G4:["AAY"], MX:["MXY"], SY:["SCX"]
};
const marks = {DL:"delta", UA:"united", AA:"american", WN:"southwest", MX:"breeze"};
const legendNames = {delta:"Delta", united:"United", american:"American", southwest:"Southwest", breeze:"Breeze", other:"Other airline"};
const carriers = {DAL:"delta", UAL:"united", AAL:"american", EDV:"delta", ENY:"american", PDT:"american", JIA:"american", GJS:"united"};
// Board flights (all, or only those with an open market) by every callsign they may fly under.
function byCallsign(flights) {
  const index = new Map();
  for (const flight of flights) {
    if (!/^\d+$/.test(flight.number)) continue;
    for (const prefix of operators[flight.airline] ?? []) {
      const key = prefix + String(Number(flight.number));
      if (!index.has(key)) index.set(key, []);
      index.get(key).push(flight);
    }
  }
  return index;
}
// The board flights an aircraft's callsign may stand for, the airline's own callsign first.
function candidatesFor(aircraft, index) {
  const match = /^([A-Z]{3})0*(\d+)$/.exec(aircraft.callsign);
  if (!match) return [];
  const [, prefix, number] = match;
  const flights = index.get(prefix + number) ?? [];
  const direct = flights.filter((flight) => operators[flight.airline][0] === prefix);
  return direct.length ? direct : flights;
}
let bettable = new Map();
let board = new Map();
const marketFor = (aircraft) => {
  const candidates = candidatesFor(aircraft, bettable);
  if (candidates.length === 1) return candidates[0];
  const inbound = aircraft.inbound ? candidates.filter((flight) => flight.kind === "A") : [];
  return inbound.length === 1 ? inbound[0] : null;
};
// The board flight behind an aircraft, for its route: the same flight number can be listed
// on several days, so candidates count once per kind and city; between an arrival and a
// departure, an aircraft heading in to MSY is the arrival.
const flightFor = (aircraft) => {
  const market = marketFor(aircraft);
  if (market) return market;
  const routes = [...new Map(candidatesFor(aircraft, board).map((flight) => [flight.kind + flight.city, flight])).values()];
  if (routes.length <= 1) return routes[0] ?? null;
  const kind = routes.filter((flight) => flight.kind === (aircraft.inbound ? "A" : "D"));
  return kind.length === 1 ? kind[0] : null;
};
const percent = (price) => Math.round(price * 100) + "%";
window.addEventListener("runway-bettable", ({detail}) => {
  const before = [...new Set([...bettable.values()].flat().map((flight) => flight.flight_key))].sort().join();
  bettable = byCallsign(detail);
  renderFeed();
  if (detail.map((flight) => flight.flight_key).sort().join() !== before) loadRemote();
});
window.addEventListener("runway-board", ({detail}) => {
  board = byCallsign(detail);
  renderRadar();
});
function openMarket(flight) {
  window.dispatchEvent(new CustomEvent("runway-select-flight", {detail:{flight_key:flight.flight_key, kind:flight.kind}}));
}
let live = {aircraft:[], fetchedAt:0, status:"connecting"};

// ---------------------------------------------------------------- theme

const systemTheme = matchMedia("(prefers-color-scheme:dark)");
function refreshThemeControl() {
  const theme = document.documentElement.dataset.theme ?? (systemTheme.matches ? "dark" : "light");
  const toggle = $(".theme-button");
  const label = theme === "dark" ? "Switch to light mode" : "Switch to dark mode";
  toggle.title = label;
  toggle.setAttribute("aria-label", label);
  toggle.innerHTML = icon(theme === "dark" ? "i-sun" : "i-moon");
  $('meta[name="theme-color"]').content = theme === "dark" ? "#111b16" : "#f6f7f2";
}
$(".theme-button").addEventListener("click", () => {
  const theme = document.documentElement.dataset.theme ?? (systemTheme.matches ? "dark" : "light");
  const next = theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem("runway-theme", next); } catch {}
  refreshThemeControl();
});
systemTheme.addEventListener("change", refreshThemeControl);
refreshThemeControl();

// ---------------------------------------------------------------- radar

const canvas = $("#map-canvas");
const ctx = canvas.getContext("2d");
const frame = $("#map");
const markers = $("#map-markers");
const pins = new Map();
// Zoomed out to about 450 NM around MSY, where most planes with an open market are (markets
// open close to an hour before arrival). Five steps out from 1x, so zooming in returns to 1x.
const DEFAULT_ZOOM = .8 ** 5;
const view = {zoom:DEFAULT_ZOOM, dx:0, dy:0, width:1, height:1};
const cityLabels = [
  ["DALLAS", -96.80,32.78], ["HOUSTON", -95.37,29.76], ["LITTLE ROCK", -92.29,34.75],
  ["MEMPHIS", -90.05,35.15], ["ATLANTA", -84.39,33.75], ["CHARLOTTE", -80.84,35.23],
  ["NASHVILLE", -86.78,36.16], ["JACKSON", -90.18,32.30], ["MOBILE", -88.04,30.70],
  ["PENSACOLA", -87.22,30.42], ["TAMPA", -82.46,27.95], ["MIAMI", -80.19,25.76],
  ["BILOXI", -88.89,30.39], ["BATON ROUGE", -91.14,30.45]
];

function project(lon, lat) {
  const lonSpan = 5.6, latSpan = 4.5;
  return [
    view.width * (.5 + (lon - msY[0]) * view.zoom / lonSpan) + view.dx,
    view.height * (.5 - (lat - msY[1]) * view.zoom / latSpan) + view.dy
  ];
}
function linePath(points) {
  points.forEach((point, index) => {
    const [x,y] = project(...point);
    if (index === 0) ctx.moveTo(x,y);
    else ctx.lineTo(x,y);
  });
}
function geography(polygons, fill, stroke) {
  ctx.beginPath();
  for (const polygon of polygons) for (const ring of polygon) {
    linePath(ring);
    ctx.closePath();
  }
  if (fill) { ctx.fillStyle = fill; ctx.fill("evenodd"); }
  ctx.strokeStyle = stroke;
  ctx.lineWidth = .7;
  ctx.stroke();
}

// Airports at the far end of MSY's flights, keyed by the city name the MSY board gives them
// (lowercased, letters and digits only), as [IATA code, longitude, latitude].
const airports = {
  atlanta:["ATL",-84.428,33.637], austin:["AUS",-97.670,30.194], baltimore:["BWI",-76.668,39.175],
  boston:["BOS",-71.005,42.364], cancun:["CUN",-86.877,21.037], charlestonsc:["CHS",-80.040,32.899],
  charlottenc:["CLT",-80.943,35.214], chicagomdw:["MDW",-87.752,41.786], chicagoohare:["ORD",-87.904,41.978],
  cincinnati:["CVG",-84.668,39.049], dallaslove:["DAL",-96.851,32.847], dallasdfw:["DFW",-97.038,32.897],
  denver:["DEN",-104.673,39.856], detroit:["DTW",-83.353,42.212], fortmyers:["RSW",-81.755,26.536],
  ftlauderdale:["FLL",-80.153,26.072], houstonhobby:["HOU",-95.279,29.646], houstoniah:["IAH",-95.341,29.984],
  kansascitymo:["MCI",-94.714,39.298], lasvegas:["LAS",-115.152,36.084], losangeles:["LAX",-118.408,33.942],
  miami:["MIA",-80.291,25.796], minneapolis:["MSP",-93.222,44.882], nashville:["BNA",-86.678,36.124],
  newyorkjfk:["JFK",-73.779,40.640], newyorklga:["LGA",-73.874,40.777], newark:["EWR",-74.169,40.690],
  orlando:["MCO",-81.309,28.429], philadelphia:["PHL",-75.241,39.872], phoenix:["PHX",-112.012,33.434],
  raleighdurham:["RDU",-78.788,35.878], saltlakecity:["SLC",-111.978,40.788], sanantonio:["SAT",-98.469,29.534],
  sandiego:["SAN",-117.190,32.734], sanfrancisco:["SFO",-122.375,37.619], seattle:["SEA",-122.309,47.449],
  stlouis:["STL",-90.370,38.749], tampa:["TPA",-82.533,27.976], washingtondca:["DCA",-77.040,38.851],
  washingtoniad:["IAD",-77.456,38.944], memphis:["MEM",-89.977,35.042], jacksonville:["JAX",-81.688,30.494],
  indianapolis:["IND",-86.294,39.717], pittsburgh:["PIT",-80.233,40.492], columbus:["CMH",-82.892,39.998],
  cleveland:["CLE",-81.850,41.411], puntacana:["PUJ",-68.364,18.567], montegobay:["MBJ",-77.913,18.504]
};
const airportOf = (city) => airports[String(city ?? "").toLowerCase().replace(/[^a-z0-9]/g, "")] ?? null;
// The route of a market's flight: from the far airport to MSY for an arrival, the other way
// for a departure.
function routeOf(flight) {
  const far = flight && airportOf(flight.city);
  if (!far) return null;
  const [code, lon, lat] = far;
  const msy = {code:"MSY", point:msY}, other = {code, point:[lon,lat]};
  return flight.kind === "A" ? {from:other, to:msy} : {from:msy, to:other};
}
// Points along the great circle from a to b, as [lon, lat].
function greatCircle(a, b, steps = 48) {
  const rad = Math.PI / 180;
  const unit = ([lon, lat]) => [Math.cos(lat*rad)*Math.cos(lon*rad), Math.cos(lat*rad)*Math.sin(lon*rad), Math.sin(lat*rad)];
  const [p, q] = [unit(a), unit(b)];
  const angle = Math.acos(Math.min(1, Math.max(-1, p[0]*q[0] + p[1]*q[1] + p[2]*q[2])));
  if (angle < 1e-6) return [a, b];
  const points = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const s = Math.sin((1-t)*angle) / Math.sin(angle), u = Math.sin(t*angle) / Math.sin(angle);
    const [x, y, z] = [s*p[0] + u*q[0], s*p[1] + u*q[1], s*p[2] + u*q[2]];
    points.push([Math.atan2(y, x) / rad, Math.atan2(z, Math.hypot(x, y)) / rad]);
  }
  return points;
}
// The flight path of a selected flight: the great circle from origin to destination, bent
// smoothly so that it runs through the aircraft (which rarely flies the exact great circle),
// solid and faint behind it, dotted ahead of it, with the far airport marked. With no
// aircraft (not airborne yet, or landed), the whole route dotted.
function drawRoute(aircraft, {from, to}) {
  let path = greatCircle(from.point, to.point, 128);
  let split = 0;
  if (aircraft) {
    const cos = Math.cos(aircraft.lat * Math.PI / 180);
    const away = ([lon, lat]) => ((lon - aircraft.lon) * cos) ** 2 + (lat - aircraft.lat) ** 2;
    split = path.reduce((best, point, index) => away(point) < away(path[best]) ? index : best, 0);
    // Shift each point by the aircraft's offset from the route, in full at the aircraft and
    // easing to none at either airport; the easing is flat at the aircraft, so no kink.
    const [offLon, offLat] = [aircraft.lon - path[split][0], aircraft.lat - path[split][1]];
    const last = path.length - 1;
    path = path.map(([lon, lat], index) => {
      const weight = index <= split ? (split ? Math.sin(Math.PI / 2 * index / split) : 1)
        : Math.cos(Math.PI / 2 * (index - split) / (last - split));
      return [lon + offLon * weight, lat + offLat * weight];
    });
  }
  ctx.save();
  ctx.strokeStyle = "#d5f383";
  ctx.lineCap = "round";
  if (split > 0) {
    ctx.globalAlpha = .45;
    ctx.lineWidth = 1.5;
    ctx.beginPath(); linePath(path.slice(0, split + 1)); ctx.stroke();
    ctx.globalAlpha = 1;
  }
  ctx.lineWidth = 2.5;
  ctx.setLineDash([0, 6]);
  ctx.beginPath(); linePath(path.slice(split)); ctx.stroke();
  ctx.setLineDash([]);
  const far = from.code === "MSY" ? to : from;
  const [x, y] = project(...far.point);
  ctx.fillStyle = "#12221d";
  ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.arc(x, y, 4, 0, Math.PI*2); ctx.fill(); ctx.stroke();
  ctx.fillStyle = "#d5f383";
  ctx.font = "bold 11px monospace";
  ctx.textAlign = "left";
  ctx.fillText(far.code, x + 8, y + 4);
  ctx.restore();
}

// Without a known route, the selected aircraft's track projected 45 NM ahead.
function drawTrajectory({lon, lat, heading}) {
  if (heading === null) return;
  const radians = Math.PI / 180;
  const course = heading * radians;
  const distanceDegrees = 45 / 60; // 60 nautical miles per degree of latitude.
  const nextLon = lon + Math.sin(course) * distanceDegrees / Math.cos(lat * radians);
  const nextLat = lat + Math.cos(course) * distanceDegrees;

  ctx.save();
  ctx.beginPath();
  linePath([[lon,lat],[nextLon,nextLat]]);
  ctx.setLineDash([6,5]);
  ctx.strokeStyle = "#d5f383";
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.restore();
}

// Traffic that is no MSY flight: a small grey plane drawn on the map, not a control.
function drawGlyph({lon, lat, heading}) {
  const [x, y] = project(lon, lat);
  if (x < -10 || y < -10 || x > view.width + 10 || y > view.height + 10) return;
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate((heading ?? 0) * Math.PI / 180);
  ctx.fillStyle = "#9fb3a466";
  ctx.beginPath();
  ctx.moveTo(0,-6); ctx.lineTo(1.2,-1.5); ctx.lineTo(6,1.5); ctx.lineTo(6,2.6); ctx.lineTo(1.2,1.2);
  ctx.lineTo(.9,4.4); ctx.lineTo(2.4,5.6); ctx.lineTo(2.4,6.4); ctx.lineTo(0,5.6); ctx.lineTo(-2.4,6.4);
  ctx.lineTo(-2.4,5.6); ctx.lineTo(-.9,4.4); ctx.lineTo(-1.2,1.2); ctx.lineTo(-6,2.6); ctx.lineTo(-6,1.5);
  ctx.lineTo(-1.2,-1.5); ctx.closePath();
  ctx.fill();
  ctx.restore();
}

// ---------------------------------------------------------------- selection
//
// One selected flight at a time, picked on the radar (only planes with an open market are
// controls there) or on the market board. `flight` is its board flight;
// `id` the aircraft once found: in the local snapshot, or anywhere by a callsign lookup
// (`tracked`). While one is selected the map follows it; with none, it centres on MSY.

let selection = null;
let following = true;

const callsignOf = (callsign) => {
  const match = /^([A-Z]{3})0*(\d+)$/.exec(callsign);
  return match ? {prefix:match[1], number:match[2]} : null;
};
// The aircraft that may be flying a board flight, best first: the airline's own callsign
// before a regional's, an aircraft heading for MSY for an arrival, then the freshest fix.
function aircraftFor(flight, aircraft) {
  const prefixes = operators[flight.airline] ?? [];
  const number = String(Number(flight.number));
  const rank = (plane) => {
    const parts = callsignOf(plane.callsign);
    return prefixes.indexOf(parts.prefix) + (plane.inbound === (flight.kind === "A") ? 0 : .5);
  };
  return aircraft.filter((plane) => {
    const parts = callsignOf(plane.callsign);
    return parts && parts.number === number && prefixes.includes(parts.prefix);
  }).sort((a, b) => rank(a) - rank(b) || (a.age ?? 0) - (b.age ?? 0));
}
function selectedAircraft() {
  if (!selection?.id) return null;
  return live.aircraft.find((plane) => plane.id === selection.id) ?? remote.get(selection.id) ??
    (selection.tracked?.id === selection.id ? selection.tracked : null);
}
const marketOfSelection = (aircraft) => (aircraft && marketFor(aircraft)) ??
  (selection?.flight?.flight_key ? [...bettable.values()].flat().find((flight) => flight.flight_key === selection.flight.flight_key) : null) ?? null;

// Glide the view so that the selected aircraft, or MSY, is in the middle of the frame.
let glide = null;
function recenter(instant = false) {
  if (!following) return;
  const aircraft = selectedAircraft();
  if (selection && !aircraft && !selection.missing) return;
  const [lon, lat] = aircraft ? [aircraft.lon, aircraft.lat] : msY;
  const target = {
    dx: -view.width * (lon - msY[0]) * view.zoom / 5.6,
    dy: view.height * (lat - msY[1]) * view.zoom / 4.5
  };
  cancelAnimationFrame(glide?.frame);
  clearTimeout(glide?.done);
  const from = {dx:view.dx, dy:view.dy};
  const finish = () => { Object.assign(view, target); glide = null; renderRadar(); };
  if (instant || Math.hypot(target.dx - from.dx, target.dy - from.dy) < 1) return finish();
  const start = performance.now();
  const step = (time) => {
    const k = Math.min(1, (time - start) / 400), eased = 1 - (1 - k) ** 3;
    view.dx = from.dx + (target.dx - from.dx) * eased;
    view.dy = from.dy + (target.dy - from.dy) * eased;
    renderRadar();
    if (k < 1) glide.frame = requestAnimationFrame(step);
  };
  glide = {frame:requestAnimationFrame(step), done:setTimeout(finish, 450)};
}

function select(next) {
  clearTimeout(selection?.retry);
  selection = next;
  following = true;
  if (selection?.flight && !selection.id) {
    const [local] = aircraftFor(selection.flight, live.aircraft);
    if (local) selection.id = local.id;
    else lookup();
  }
  renderRadar();
  recenter();
}
function selectAircraft(id) {
  if (selection?.id === id) return select(null);
  const aircraft = live.aircraft.find((plane) => plane.id === id) ?? remote.get(id);
  if (!aircraft) return;
  select({flight:flightFor(aircraft), id, tracked:live.aircraft.includes(aircraft) ? null : aircraft});
  const market = marketFor(aircraft);
  if (market) openMarket(market);
}
// A flight picked on the market board (runway-chain.js).
window.addEventListener("runway-focus-flight", ({detail}) => {
  if (!detail?.airline || !/^\d+$/.test(detail.number ?? "")) return;
  select({flight:detail, id:null});
});

// Where a selected flight is when it is not in the local snapshot: adsb.fi by callsign.
// Only an answer without the flight means it is not airborne; a failed lookup (adsb.fi
// rate-limits them) keeps the flight "locating" and tries again, backing off.
async function lookup() {
  const asked = selection;
  if (!asked?.flight || asked.looking) return;
  const callsigns = (operators[asked.flight.airline] ?? []).map((prefix) => prefix + String(Number(asked.flight.number)));
  if (!callsigns.length) { asked.missing = true; return renderRadar(); }
  clearTimeout(asked.retry);
  asked.looking = true;
  let answer = null, wait = 0;
  try {
    const response = await fetch(`/api/aircraft?callsigns=${callsigns.join(",")}`, {signal:AbortSignal.timeout(25000)});
    if (response.ok) answer = await response.json();
    else wait = Number(response.headers.get("retry-after")) * 1000;
  } catch {}
  asked.looking = false;
  if (selection !== asked) return;
  if (asked.id && live.aircraft.some((plane) => plane.id === asked.id)) return;
  if (!Array.isArray(answer?.aircraft)) {
    asked.failures = (asked.failures ?? 0) + 1;
    asked.retry = setTimeout(lookup, Math.max(wait || 0, Math.min(30000, 3000 * 2 ** (asked.failures - 1))));
    return renderRadar();
  }
  asked.failures = 0;
  const [found] = aircraftFor(asked.flight, answer.aircraft.map(parseTracked).filter(Boolean));
  asked.tracked = found ?? null;
  asked.id = found?.id ?? null;
  asked.missing = !found;
  renderRadar();
  recenter();
}
setInterval(() => {
  if (selection?.flight && !selection.looking && !selection.failures && !remote.has(selection.id) &&
      !live.aircraft.some((plane) => plane.id === selection.id)) lookup();
}, 30000);

// Every flight with an open market that is in the air beyond the local snapshot, by aircraft
// id, so it shows on the radar wherever it is. Looked up by callsign once a minute, eight
// callsigns to a request (the publisher spaces them out for adsb.fi).
let remote = new Map();
let remoteLoading = false;
async function loadRemote() {
  if (remoteLoading) return;
  remoteLoading = true;
  try {
    const flights = [...new Map([...bettable.values()].flat().map((flight) => [flight.flight_key, flight])).values()]
      .filter((flight) => !aircraftFor(flight, live.aircraft).length)
      .sort((a, b) => a.flight_key.localeCompare(b.flight_key));
    const batches = [];
    for (const flight of flights) {
      const callsigns = (operators[flight.airline] ?? []).map((prefix) => prefix + String(Number(flight.number)));
      const last = batches.at(-1);
      if (last && last.callsigns.length + callsigns.length <= 8) { last.callsigns.push(...callsigns); last.flights.push(flight); }
      else batches.push({callsigns, flights:[flight]});
    }
    const found = new Map();
    for (const batch of batches) {
      try {
        const response = await fetch(`/api/aircraft?callsigns=${batch.callsigns.join(",")}`, {signal:AbortSignal.timeout(25000)});
        if (!response.ok) throw new Error("lookup failed");
        const aircraft = ((await response.json()).aircraft ?? []).map(parseTracked).filter((plane) => plane && !plane.ground);
        for (const flight of batch.flights) {
          const [plane] = aircraftFor(flight, aircraft);
          if (plane) found.set(plane.id, plane);
        }
      } catch {
        // Keep what this batch showed last time rather than dropping its aircraft.
        for (const [id, plane] of remote) if (batch.flights.some((flight) => aircraftFor(flight, [plane]).length)) found.set(id, plane);
      }
    }
    remote = found;
  } finally {
    remoteLoading = false;
  }
  renderRadar();
  recenter();
}
setInterval(loadRemote, 60000);

// ---------------------------------------------------------------- pins

function pin(aircraft, market, flight, selected) {
  const id = aircraft.id;
  if (!pins.has(id)) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "map-pin live-flight";
    button.innerHTML = `${icon("i-plane")}<span class="pin-label"></span>`;
    button.addEventListener("click", () => selectAircraft(id));
    pins.set(id, button);
    markers.append(button);
  }
  const button = pins.get(id);
  button.querySelector(".pin-label").textContent = market ? `${market.airline} ${market.number} · Late ${percent(market.late)}` :
    flight ? `${flight.airline} ${flight.number} · ${aircraft.ground ? "on the ground" : "no market"}` : aircraft.callsign;
  if (market) button.dataset.carrier = marks[market.airline] ?? "other";
  else delete button.dataset.carrier;
  button.classList.toggle("has-market", Boolean(market));
  button.classList.toggle("board-flight", !market);
  button.classList.toggle("ground", Boolean(aircraft.ground));
  button.classList.toggle("selected", selected);
  button.setAttribute("aria-pressed", String(selected));
  return button;
}
function placePin(button, x, y, heading, accessible) {
  button.hidden = x < 12 || y < 12 || x > view.width - 12 || y > view.height - 12;
  button.style.left = x + "px";
  button.style.top = y + "px";
  button.style.setProperty("--bearing", (heading ?? 0) + "deg");
  button.setAttribute("aria-label", accessible);
}

function renderRadar() {
  const {width, height} = view;
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = "#12221d";
  ctx.fillRect(0, 0, width, height);
  geography(flightMapData.land, "#23372f", "#546a58");
  geography(flightMapData.states, null, "#526b5a");
  ctx.strokeStyle = "#8bac9418";
  ctx.lineWidth = .8;
  for (let lon = -125; lon <= -65; lon += .5) {
    ctx.beginPath(); linePath([[lon,15],[lon,50]]); ctx.stroke();
  }
  for (let lat = 15; lat <= 50; lat += .5) {
    ctx.beginPath(); linePath([[-125,lat],[-65,lat]]); ctx.stroke();
  }

  const [mx,my] = project(...msY);
  for (const radius of [.35,.75,1.25]) {
    const xRadius = Math.abs(project(msY[0] + radius * 1.15, msY[1])[0] - mx);
    const yRadius = Math.abs(project(msY[0], msY[1] + radius)[1] - my);
    ctx.beginPath();
    ctx.ellipse(mx,my,xRadius,yRadius,0,0,Math.PI * 2);
    ctx.strokeStyle = "#bdda8d4d";
    ctx.stroke();
  }

  ctx.font = "600 9px monospace";
  ctx.textAlign = "left";
  for (const [name,lon,lat] of cityLabels) {
    const [x,y] = project(lon,lat);
    ctx.fillStyle = "#aec0ad";
    ctx.fillRect(x-1,y-1,2,2);
    ctx.fillText(name,x+4,y-4);
  }

  const aircraft = selectedAircraft();
  const flight = selection && (selection.flight ?? (aircraft && flightFor(aircraft)));
  const route = routeOf(flight);
  if (route && (aircraft || selection.missing)) drawRoute(aircraft, route);
  else if (aircraft) drawTrajectory(aircraft);

  // Aircraft with an open market are controls (and the selected one); the rest is background.
  const local = new Set(live.aircraft.map((plane) => plane.id));
  const traffic = [...live.aircraft, ...[...remote.values()].filter((plane) => !local.has(plane.id))];
  if (aircraft && !traffic.some((plane) => plane.id === aircraft.id)) traffic.push(aircraft);
  const displayed = new Set();
  let background = 0;
  for (const plane of traffic) {
    const selected = Boolean(aircraft) && plane.id === aircraft.id;
    const market = marketFor(plane);
    const boardFlight = market ?? flightFor(plane) ?? (selected ? flight : null);
    if (!market && !selected) { drawGlyph(plane); background++; continue; }
    const [x,y] = project(plane.lon, plane.lat);
    const button = pin(plane, market, boardFlight, selected);
    placePin(button,x,y,plane.ground ? 0 : plane.heading,`${plane.callsign}, ${Math.round(plane.distance)} nautical miles from New Orleans${market ? `, ${market.airline} ${market.number}, market open, Late ${percent(market.late)}` : boardFlight ? `, ${boardFlight.airline} ${boardFlight.number}, no open market` : ""}`);
    displayed.add(plane.id);
  }
  frame.dataset.background = background;
  for (const [id, button] of pins) if (!displayed.has(id)) {
    button.remove();
    pins.delete(id);
  }

  ctx.fillStyle = "#d5f383";
  ctx.beginPath(); ctx.arc(mx,my,4,0,Math.PI*2); ctx.fill();
  ctx.strokeStyle = "#203821";
  ctx.lineWidth = 1.2; ctx.stroke();
  ctx.font = "bold 11px monospace";
  ctx.textAlign = "right";
  ctx.fillText("MSY",mx-9,my+4);

  const key = $("#trajectory-key");
  key.hidden = !selection || (!route && !aircraft?.heading && aircraft?.heading !== 0);
  key.textContent = route ? `${route.from.code} → ${route.to.code} ${aircraft ? "flight path" : selection?.missing ? "· not airborne" : "· locating…"}` : "– – Projected track";
  const market = selection && marketOfSelection(aircraft);
  const name = flight ? `${flight.airline} ${flight.number}` : null;
  // The selected flight's telemetry; nothing while no flight is selected.
  const telemetry = $("#telemetry");
  telemetry.hidden = !selection;
  if (selection) telemetry.innerHTML = [
    ["Market",market ? `${market.airline} ${market.number} · Late ${percent(market.late)}` : "No open market"],
    ["Aircraft",aircraft?.callsign ?? name ?? "—"],
    ["Altitude",aircraft ? (aircraft.ground ? "On the ground" : `${count.format(aircraft.altitude)} ft`) : selection.missing ? "Not airborne" : "Locating…"],
    ["Distance",aircraft ? `${count.format(Math.round(aircraft.distance))} NM` : "—"]
  ].map(([label,value]) => `<div><span class="telemetry-label">${label}</span><strong>${value}</strong></div>`).join("");

  // How many markets are in the air, and a legend of just the airlines on screen.
  const flying = traffic.filter(marketFor);
  $("#radar-count").textContent = flying.length ? `${flying.length} in the air` : "";
  const airlines = [...new Set(flying.map((plane) => marketFor(plane).airline))]
    .map((code) => marks[code] ?? "other").filter((carrier, index, all) => all.indexOf(carrier) === index);
  const legendMarkup = airlines.map((carrier) => `<span><i class="radar-${carrier}"></i>${legendNames[carrier]}</span>`).join("");
  const legend = $("#map-legend");
  if (legend.innerHTML !== legendMarkup) legend.innerHTML = legendMarkup;
  legend.hidden = !airlines.length;
}

function resizeRadar() {
  view.width = frame.clientWidth || 1;
  view.height = frame.clientHeight || 1;
  const scale = Math.min(devicePixelRatio || 1, 2);
  canvas.width = Math.round(view.width * scale);
  canvas.height = Math.round(view.height * scale);
  ctx.setTransform(scale,0,0,scale,0,0);
  recenter(true);
  renderRadar();
}
new ResizeObserver(resizeRadar).observe(frame);

for (const button of $$("[data-zoom]")) button.addEventListener("click", () => {
  view.zoom = Math.min(3, Math.max(.2, view.zoom * (button.dataset.zoom === "1" ? 1.25 : .8)));
  recenter(true);
  renderRadar();
});
$("[data-reset-map]").addEventListener("click", () => {
  view.zoom = DEFAULT_ZOOM;
  select(null);
});
$("#radar").addEventListener("keydown", (event) => {
  if (event.key === "Escape" && selection) select(null);
});
$("#expand-map").addEventListener("click", async () => {
  const radar = $("#radar");
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await radar.requestFullscreen();
  } catch {
    radar.classList.toggle("expanded");
  }
  const expanded = document.fullscreenElement === radar || radar.classList.contains("expanded");
  $("#expand-map").setAttribute("aria-label", expanded ? "Close expanded radar" : "Expand radar");
});
let drag;
canvas.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  drag = {x:event.clientX, y:event.clientY, dx:view.dx, dy:view.dy};
  canvas.setPointerCapture(event.pointerId);
});
canvas.addEventListener("pointermove", (event) => {
  if (!drag) return;
  following = false;
  cancelAnimationFrame(glide?.frame);
  clearTimeout(glide?.done);
  view.dx = drag.dx + event.clientX - drag.x;
  view.dy = drag.dy + event.clientY - drag.y;
  renderRadar();
});
for (const name of ["pointerup","pointercancel","lostpointercapture"]) canvas.addEventListener(name, () => { drag = null; });

// ---------------------------------------------------------------- ADS-B feed

function parseAircraft(row) {
  if (!row || typeof row !== "object" || typeof row.hex !== "string") return null;
  const callsign = typeof row.flight === "string" ? row.flight.trim().toUpperCase() : "";
  const altitude = row.alt_baro;
  const distance = row.dst;
  if (!/^[A-Z0-9]{2,8}$/.test(callsign) || !/^~?[a-f0-9]{6}$/i.test(row.hex) ||
      ![row.lon, row.lat, altitude, distance, row.seen_pos].every(Number.isFinite) ||
      row.seen_pos > 60 || distance < 0 || distance > 125 || altitude < 100) return null;
  const heading = Number.isFinite(row.track) ? row.track : null;
  const inboundAngle = heading !== null && Number.isFinite(row.dir) ? Math.abs((heading - row.dir + 360) % 360 - 180) : Infinity;
  const inbound = (distance < 18 || inboundAngle < 47) && altitude <= Math.min(13000,1900 + distance * 170) &&
    (row.baro_rate ?? row.geom_rate ?? 0) <= 500;
  const carrier = carriers[callsign.slice(0,3)];
  return {id:row.hex.toLowerCase(), callsign, carrier, inbound, altitude, distance, heading, lon:row.lon, lat:row.lat, age:row.seen_pos};
}

// An aircraft found by callsign anywhere: no range or altitude limit, possibly on the
// ground, and its distance and bearing to MSY worked out here.
function parseTracked(row) {
  if (!row || typeof row !== "object" || typeof row.hex !== "string" || !/^~?[a-f0-9]{6}$/i.test(row.hex)) return null;
  const callsign = typeof row.flight === "string" ? row.flight.trim().toUpperCase() : "";
  const ground = row.alt_baro === "ground";
  if (!/^[A-Z0-9]{2,8}$/.test(callsign) || ![row.lon, row.lat, row.seen_pos].every(Number.isFinite) ||
      row.seen_pos > 300 || (!ground && !Number.isFinite(row.alt_baro))) return null;
  const rad = Math.PI / 180;
  const [lon1, lat1, lon2, lat2] = [row.lon * rad, row.lat * rad, msY[0] * rad, msY[1] * rad];
  const distance = 2 * 3440.065 * Math.asin(Math.sqrt(Math.sin((lat2 - lat1) / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin((lon2 - lon1) / 2) ** 2));
  const bearing = (Math.atan2(Math.sin(lon2 - lon1) * Math.cos(lat2),
    Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(lon2 - lon1)) / rad + 360) % 360;
  const heading = Number.isFinite(row.track) ? row.track : null;
  const inbound = !ground && heading !== null && Math.abs((heading - bearing + 540) % 360 - 180) < 60;
  return {id:row.hex.toLowerCase(), callsign, carrier:carriers[callsign.slice(0,3)], inbound, ground,
    altitude:ground ? 0 : row.alt_baro, distance, heading, lon:row.lon, lat:row.lat, age:row.seen_pos};
}

// The feed state goes in the radar's tag; the time of the snapshot in its tooltip.
function renderFeed() {
  const tag = $("#radar-tag");
  tag.innerHTML = `<i></i> ${{live:"ADS-B live", stale:"Last snapshot", offline:"ADS-B offline"}[live.status] ?? "ADS-B"}`;
  tag.title = live.fetchedAt ? `adsb.fi snapshot from ${utc(live.fetchedAt)}` : "Connecting to adsb.fi";
  renderRadar();
}

async function loadLive() {
  try {
    const response = await fetch("/api/arrivals", {signal:AbortSignal.timeout(25000)});
    if (!response.ok) throw new Error("Live feed unavailable");
    const data = await response.json();
    if (!Array.isArray(data.aircraft) || !Number.isFinite(data.fetchedAt)) throw new Error("Invalid feed");
    live = {
      aircraft:data.aircraft.map(parseAircraft).filter(Boolean).sort((a,b) => a.distance - b.distance),
      fetchedAt:data.fetchedAt,
      status:data.stale ? "stale" : "live"
    };
    // A selected aircraft that left the snapshot: look its flight up further out, or let go
    // of traffic that is no MSY flight. A selected flight not found yet may now be in range.
    if (selection) {
      const local = selection.id && live.aircraft.some((plane) => plane.id === selection.id);
      if (!local && selection.flight) {
        const [found] = aircraftFor(selection.flight, live.aircraft);
        if (found) Object.assign(selection, {id:found.id, tracked:null, missing:false});
        else if (!selection.tracked && !selection.looking) lookup();
      } else if (!local) selection = null;
    }
  } catch {
    live.status = live.fetchedAt ? "stale" : "offline";
  }
  renderFeed();
  recenter();
  // Until a first snapshot arrives, retry soon; after that, poll every 30 seconds.
  setTimeout(loadLive, live.fetchedAt ? 30000 : 5000);
}

loadLive();
