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
const marks = {DL:"delta", UA:"united", AA:"american"};
const carriers = {DAL:"delta", UAL:"united", AAL:"american", EDV:"delta", ENY:"american", PDT:"american", JIA:"american", GJS:"united"};
let bettable = new Map();
const marketFor = (aircraft) => {
  const match = /^([A-Z]{3})0*(\d+)$/.exec(aircraft.callsign);
  if (!match) return null;
  const [, prefix, number] = match;
  const flights = bettable.get(prefix + number) ?? [];
  const direct = flights.filter((flight) => operators[flight.airline][0] === prefix);
  const candidates = direct.length ? direct : flights;
  if (candidates.length === 1) return candidates[0];
  const inbound = aircraft.inbound ? candidates.filter((flight) => flight.kind === "A") : [];
  return inbound.length === 1 ? inbound[0] : null;
};
const percent = (price) => Math.round(price * 100) + "%";
window.addEventListener("runway-bettable", ({detail}) => {
  const byCallsign = new Map();
  for (const flight of detail) {
    if (!/^\d+$/.test(flight.number)) continue;
    for (const prefix of operators[flight.airline] ?? []) {
      const key = prefix + String(Number(flight.number));
      if (!byCallsign.has(key)) byCallsign.set(key, []);
      byCallsign.get(key).push(flight);
    }
  }
  bettable = byCallsign;
  renderFeed();
});
function openMarket(flight) {
  window.dispatchEvent(new CustomEvent("runway-select-flight", {detail:{flight_key:flight.flight_key, kind:flight.kind}}));
}
let live = {aircraft:[], fetchedAt:0, status:"connecting"};
let selectedLive = null;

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
const nearbyFlights = $("#nearby-flights");
const pins = new Map();
const view = {zoom:1, dx:0, dy:0, width:1, height:1};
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

function selectAircraft(id, center = false) {
  const aircraft = live.aircraft.find((plane) => plane.id === id);
  if (!aircraft) return;
  selectedLive = id;
  if (center) {
    const [x, y] = project(aircraft.lon, aircraft.lat);
    if (x < 20 || y < 20 || x > view.width - 20 || y > view.height - 20) {
      view.dx += view.width / 2 - x;
      view.dy += view.height / 2 - y;
    }
  }
  renderRadar();
  updateNearbySelection();
  const market = marketFor(aircraft);
  if (market) openMarket(market);
  else if (center) $("#radar").scrollIntoView({block:"nearest"});
}

function pin(aircraft, flight) {
  const id = aircraft.id;
  const pinned = id === selectedLive;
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
  button.querySelector(".pin-label").textContent = flight ? `${flight.airline} ${flight.number} · Late ${percent(flight.late)}` : `${aircraft.callsign} · ${Math.round(aircraft.distance)} NM`;
  const carrier = flight ? marks[flight.airline] ?? "other" : aircraft.carrier;
  if (carrier) button.dataset.carrier = carrier;
  else delete button.dataset.carrier;
  button.classList.toggle("has-market", Boolean(flight));
  button.classList.toggle("selected", pinned);
  button.setAttribute("aria-pressed", String(pinned));
  return button;
}
function placePin(button, x, y, heading, accessible) {
  button.hidden = x < 12 || y < 12 || x > view.width - 12 || y > view.height - 12;
  button.style.left = x + "px";
  button.style.top = y + "px";
  button.style.setProperty("--bearing", heading + "deg");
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
  for (let lon = -120; lon <= -70; lon += .5) {
    ctx.beginPath(); linePath([[lon,19],[lon,49]]); ctx.stroke();
  }
  for (let lat = 19; lat <= 49; lat += .5) {
    ctx.beginPath(); linePath([[-120,lat],[-70,lat]]); ctx.stroke();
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

  const aircraft = live.aircraft.find((item) => item.id === selectedLive);
  if (aircraft) drawTrajectory(aircraft);

  const displayed = new Set();
  for (const aircraft of live.aircraft) {
    const [x,y] = project(aircraft.lon, aircraft.lat);
    const flight = marketFor(aircraft);
    const button = pin(aircraft, flight);
    placePin(button,x,y,aircraft.heading ?? 0,`${aircraft.callsign}, ${Math.round(aircraft.distance)} nautical miles from New Orleans${flight ? `, ${flight.airline} ${flight.number}, market open, Late ${percent(flight.late)}` : ""}`);
    displayed.add(aircraft.id);
  }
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

  const market = aircraft && marketFor(aircraft);
  $("#trajectory-key").hidden = !aircraft || aircraft.heading === null;
  const telemetry = [
    ["Feed",live.status === "live" ? "ADS-B live" : live.status === "stale" ? "Last fix" : "ADS-B"],
    aircraft ? ["Market",market ? `${market.airline} ${market.number} · Late ${percent(market.late)}` : "No open market"] :
      ["Markets in the air",`${live.aircraft.filter(marketFor).length} of ${new Set([...bettable.values()].flat()).size}`],
    ["Aircraft",aircraft?.callsign ?? live.aircraft.length],
    ["Altitude",aircraft ? `${count.format(aircraft.altitude)} ft` : "—"],
    ["Distance",aircraft ? `${Math.round(aircraft.distance)} NM` : "—"]
  ];
  $("#telemetry").innerHTML = telemetry.map(([label,value]) =>
    `<div><span class="telemetry-label">${label}</span><strong>${value}</strong></div>`).join("");
}

function resizeRadar() {
  view.width = frame.clientWidth || 1;
  view.height = frame.clientHeight || 1;
  const scale = Math.min(devicePixelRatio || 1, 2);
  canvas.width = Math.round(view.width * scale);
  canvas.height = Math.round(view.height * scale);
  ctx.setTransform(scale,0,0,scale,0,0);
  renderRadar();
}
new ResizeObserver(resizeRadar).observe(frame);

for (const button of $$("[data-zoom]")) button.addEventListener("click", () => {
  view.zoom = Math.min(3, Math.max(.7, view.zoom * (button.dataset.zoom === "1" ? 1.25 : .8)));
  renderRadar();
});
$("[data-reset-map]").addEventListener("click", () => {
  Object.assign(view, {zoom:1, dx:0, dy:0});
  renderRadar();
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
  return {id:row.hex.toLowerCase(), callsign, carrier, inbound, altitude, distance, heading, lon:row.lon, lat:row.lat};
}

function updateNearbySelection() {
  for (const button of nearbyFlights.querySelectorAll("button")) {
    button.setAttribute("aria-pressed", String(button.dataset.aircraft === selectedLive));
  }
}

function renderNearby() {
  const airlineTraffic = live.aircraft.filter((aircraft) => aircraft.carrier || marketFor(aircraft));
  const incoming = airlineTraffic.filter((aircraft) => aircraft.inbound);
  const visible = (incoming.length ? incoming : airlineTraffic.length ? airlineTraffic : live.aircraft).slice(0,6);
  const status = {
    connecting:"Connecting to the live flight feed…",
    offline:"The live flight feed is unavailable. Retrying automatically.",
    stale:"Showing the last available aircraft snapshot.",
    live: incoming.length ? "Likely arrivals based on heading and altitude." :
      visible.length ? "Showing nearby aircraft." : "No tracked aircraft in the latest snapshot."
  };
  $("#nearby-status").textContent = status[live.status] + (live.fetchedAt ? ` Updated ${utc(live.fetchedAt)}.` : "");
  const focused = nearbyFlights.contains(document.activeElement) ? document.activeElement.dataset.aircraft : null;
  nearbyFlights.innerHTML = visible.map((aircraft) => {
    const market = marketFor(aircraft);
    const carrier = market ? marks[market.airline] ?? "other" : aircraft.carrier ?? "traffic";
    const detail = market ? `${market.airline} ${market.number} · Late ${percent(market.late)}` : "No open market";
    return `<li><button type="button" data-aircraft="${aircraft.id}" data-carrier="${carrier}" aria-pressed="false">${icon("plane")}<span><strong>${aircraft.callsign}</strong><small>${detail}</small></span><span class="nearby-distance">${Math.round(aircraft.distance)} NM</span></button></li>`;
  }).join("");
  updateNearbySelection();
  if (focused) nearbyFlights.querySelector(`[data-aircraft="${CSS.escape(focused)}"]`)?.focus({preventScroll:true});
}

nearbyFlights.addEventListener("click", (event) => {
  const button = event.target.closest("[data-aircraft]");
  if (button) selectAircraft(button.dataset.aircraft, true);
});

// The feed state goes in the radar's tag; the time of the snapshot in its tooltip.
function renderFeed() {
  const tag = $("#radar-tag");
  tag.innerHTML = `<i></i> ${{live:"ADS-B live", stale:"Last snapshot", offline:"ADS-B offline"}[live.status] ?? "ADS-B"}`;
  tag.title = live.fetchedAt ? `adsb.lol snapshot from ${utc(live.fetchedAt)}` : "Connecting to adsb.lol";
  renderRadar();
  renderNearby();
}

async function loadLive() {
  try {
    const response = await fetch("/api/arrivals", {signal:AbortSignal.timeout(12000)});
    if (!response.ok) throw new Error("Live feed unavailable");
    const data = await response.json();
    if (!Array.isArray(data.aircraft) || !Number.isFinite(data.fetchedAt)) throw new Error("Invalid feed");
    live = {
      aircraft:data.aircraft.map(parseAircraft).filter(Boolean).sort((a,b) => a.distance - b.distance),
      fetchedAt:data.fetchedAt,
      status:data.stale ? "stale" : "live"
    };
    if (!live.aircraft.some((aircraft) => aircraft.id === selectedLive)) selectedLive = null;
  } catch {
    live.status = live.fetchedAt ? "stale" : "offline";
  }
  renderFeed();
}

loadLive();
setInterval(loadLive, 30000);
function updateClock() { $("#radar-clock").textContent = utc(Date.now()); }
updateClock();
setInterval(updateClock, 1000);
