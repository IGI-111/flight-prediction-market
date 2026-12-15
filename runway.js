const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const icon = (name) => `<svg aria-hidden="true"><use href="#${name.startsWith("i-") ? name : "i-" + name}"/></svg>`;
const dollars = new Intl.NumberFormat("en-US", {style:"currency", currency:"USD"});
const count = new Intl.NumberFormat("en-US");
const signedDollars = new Intl.NumberFormat("en-US", {style:"currency", currency:"USD", signDisplay:"exceptZero"});
const money = (cents) => dollars.format(cents / 100);
const utc = (time) => new Date(time).toISOString().slice(11, 19) + " UTC";
const minute = 60000;
const cycleDuration = 48 * minute;
const msY = [-90.258, 29.9934];
const airlines = {delta:"Delta Air Lines", united:"United Airlines", american:"American Airlines"};
const shortAirlines = {delta:"Delta", united:"United", american:"American"};
const airportNames = {ATL:"Atlanta", CLT:"Charlotte", IAH:"Houston", DFW:"Dallas–Fort Worth", ORD:"Chicago", MIA:"Miami", DTW:"Detroit", DEN:"Denver", MSP:"Minneapolis", EWR:"Newark", LGA:"New York", PHL:"Philadelphia"};
const legacyFlights = [
  {id:"DL 482", airline:"delta", origin:"ATL", start:[-84.43,33.64], departed:-52, arrives:11, delay:43, est:42, volume:24800, altitude:15800, speed:322},
  {id:"UA 1278", airline:"united", origin:"IAH", start:[-95.34,29.98], departed:-36, arrives:22, delay:3, est:6, volume:15600, altitude:25300, speed:395},
  {id:"AA 1834", airline:"american", origin:"DFW", start:[-97.04,32.90], departed:-47, arrives:26, delay:-20, est:-18, volume:12600, altitude:33200, speed:427},
  {id:"AA 2189", airline:"american", origin:"CLT", start:[-80.94,35.21], departed:-56, arrives:16, delay:34, est:31, volume:10200, altitude:24100, speed:410},
  {id:"UA 2336", airline:"united", origin:"ORD", start:[-87.91,41.98], departed:-54, arrives:34, delay:-7, est:-9, volume:8400, altitude:34700, speed:440},
  {id:"DL 2145", airline:"delta", origin:"DTW", start:[-83.36,42.21], departed:-53, arrives:30, delay:9, est:12, volume:6700, altitude:36000, speed:435},
  {id:"AA 1961", airline:"american", origin:"MIA", start:[-80.28,25.80], departed:7, arrives:41, delay:-12, est:-10, volume:3600, altitude:15500, speed:310},
  {id:"UA 1662", airline:"united", origin:"DEN", start:[-104.67,39.86], departed:10, arrives:44, delay:21, est:19, volume:2300, altitude:30000, speed:400}
];
const demoRoutes = [
  {id:"DL 1067", origin:"ATL", arrives:8, delay:19, est:24},
  {id:"UA 1562", origin:"IAH", arrives:14, delay:-4, est:-7},
  {id:"AA 1358", origin:"DFW", arrives:18, delay:35, est:31},
  {id:"AA 2471", origin:"CLT", arrives:23, delay:3, est:6},
  {id:"UA 2148", origin:"EWR", start:[-74.17,40.69], arrives:31, delay:16, est:12},
  {id:"DL 1893", origin:"MSP", start:[-93.22,44.88], arrives:36, delay:-12, est:-10},
  {id:"AA 1470", origin:"PHL", start:[-75.24,39.87], departed:4, arrives:42, delay:5, est:3},
  {id:"UA 1816", origin:"DEN", departed:8, arrives:48, delay:28, est:23}
];

function demoFlightSet(clock) {
  return demoRoutes.map((route,index) => {
    const [prefix, number] = route.id.split(" ");
    const sequence = (Number(number) - 1000 + clock.cycle * 29) % 3000 + 1000;
    const variation = clock.cycle === 0 ? 0 : (clock.cycle * 11 + index * 7) % 23 - 11;
    return {
      ...legacyFlights[index], ...route, id:`${prefix} ${sequence}`,
      delay:route.delay + variation, est:route.est + variation, demoStart:clock.startsAt
    };
  });
}
const storageKey = "runway-paper-markets-v1";
const freshAccount = () => {
  const epoch = Date.now();
  return {epoch, demoEpoch:epoch, trades:[]};
};

function readAccount(fallback = freshAccount()) {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey));
    if (Number.isFinite(saved?.epoch) && saved.epoch <= Date.now() && Array.isArray(saved.trades)) {
      if (!Number.isFinite(saved.demoEpoch)) saved.demoEpoch = Date.now();
      return saved;
    }
  } catch {}
  return fallback;
}
let account = readAccount();
function saveAccount() {
  try { localStorage.setItem(storageKey, JSON.stringify(account)); }
  catch { /* Keep the session usable when storage is disabled. */ }
}
saveAccount();

// Paper positions live in browser storage. Serialize writes between tabs when locks are available.
function updateAccount(change) {
  const apply = () => {
    account = readAccount(account);
    const changed = change();
    if (changed) saveAccount();
    return changed;
  };
  return navigator.locks ? navigator.locks.request(storageKey, apply) : Promise.resolve(apply());
}

let demoRound = demoClock();
let flights = demoFlightSet(demoRound);
let selectedFlight = flights[0];
let ticketScope = "flight";
let bundleAirline = "delta";
let viewedPosition = null;
const parlayDrafts = {demo:{startsAt:null,legs:[]},live:{legs:[]}};
let parlayMarkup = "";
let selectedPaper = selectedFlight;
let marketSource = "demo";
let sourceSelected = false;
let liveMarkets = {status:"connecting", updatedAt:null, flights:[], settlements:{}};
let submitting = false;
let marketRequest = 0;
const pendingCloses = new Set();
const marketFlights = () => marketSource === "live" ? liveMarkets.flights : flights;
const keyFor = (flight) => flight?.key ?? flight?.id;
const landingTime = new Intl.DateTimeFormat("en-US", {timeZone:"America/Chicago", hour:"numeric", minute:"2-digit", timeZoneName:"short"});
const isLiveMarket = (flight) => Boolean(flight?.key);
const isLiveTrade = (trade) => Boolean(trade.key || trade.legs?.[0]?.key);

function tradable(flight, elapsed) {
  if (!flight) return false;
  return isLiveMarket(flight) ? liveMarkets.status === "live" && flight.tradable && Date.now() < flight.closeAt :
    statusFor(flight, elapsed) !== "arrived";
}
let boardTab = "flights";
let selectedAirline = "all";
let selectedStatus = "all";
let market = "late";
let line = 30;
let side = "over";
let layer = "paper";
let live = {aircraft:[], fetchedAt:0, status:"connecting"};
let selectedLive = null;
let toastTimer;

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

function demoClock(now = Date.now()) {
  const elapsed = Math.max(0, now - account.demoEpoch);
  const cycle = Math.floor(elapsed / cycleDuration);
  return {cycle, startsAt:account.demoEpoch + cycle * cycleDuration, elapsed:(elapsed % cycleDuration) / minute};
}

function rollDemoFlights(clock) {
  if (demoRound.startsAt === clock.startsAt) return;
  demoRound = clock;
  flights = demoFlightSet(clock);
  selectedPaper = flights[0];
  if (marketSource === "demo") {
    selectedFlight = selectedPaper;
    if (selectedStatus === "arrived") {
      selectedStatus = "all";
      $("#status-filter").value = "all";
    }
  }
}
function statusFor(flight, elapsed) {
  if (isLiveMarket(flight)) return flight.status === "landed" ? "arrived" : flight.status;
  if (elapsed < flight.departed) return "scheduled";
  return elapsed < flight.arrives ? "airborne" : "arrived";
}
function estimate(flight, elapsed) {
  if (isLiveMarket(flight)) {
    const runwayArrival = flight.actualOn ?? flight.estimatedOn;
    return runwayArrival === null ? null : Math.round((runwayArrival - flight.scheduledOn) / minute);
  }
  if (elapsed >= flight.arrives) return flight.delay;
  return Math.round(flight.est + Math.sin(elapsed * .7) * 2);
}
function quote(flight, type, threshold, elapsed) {
  if (isLiveMarket(flight)) return (type === "ontime" ? flight.prices?.ontime : flight.prices?.[type]?.[threshold]) ?? null;
  const lateBy = estimate(flight, elapsed);
  const outcomes = {
    late: () => 50 + (lateBy - threshold) * 1.18,
    early: () => 50 + (-lateBy - threshold) * 1.18,
    ontime: () => 69 - Math.abs(lateBy) * 1.7
  };
  return Math.min(96, Math.max(4, Math.round(outcomes[type]())));
}
function legResult(trade, leg) {
  const flight = leg.key ? null : demoFlightForLeg(trade,leg);
  const settlesAt = flight ? flight.demoStart + flight.arrives * minute : Infinity;
  const resolution = leg.key ? leg.resolution ?? liveMarkets.settlements[leg.key] :
    Date.now() >= settlesAt ? {status:"landed",delayMs:flight.delay * minute} : null;
  if (!resolution) return "open";
  if (resolution.status === "void") return "void";
  const delay = resolution.delayMs / minute;
  const pick = trade.parlay ? leg : trade;
  const overWins = leg.key ?
    (pick.market === "ontime" ? resolution.overWins.ontime : resolution.overWins[pick.market][pick.line]) :
    pick.market === "ontime" ? Math.abs(delay) <= 5 : (pick.market === "early" ? -delay : delay) > pick.line;
  return overWins === (pick.side === "over") ? "won" : "lost";
}

function resultFor(trade) {
  if (trade.closed) {
    return {status:"closed", label:"Closed", payout:trade.closed.price * trade.quantity};
  }
  const results = (trade.legs ?? [trade]).map((leg) => legResult(trade,leg));
  if (results.includes("void")) return {status:"void", label:"Voided · Refunded", payout:trade.cost};
  if (results.includes("open")) return {status:"open", label:"Open", payout:0};
  const won = results.every((result) => result === "won");
  const payout = won ? trade.quantity * 100 : 0;
  return {status:"settled", label:won ? `Won ${money(payout)}` : "Settled · $0.00", payout};
}
function balance() {
  return 100000 + account.trades.reduce((sum, trade) => sum - trade.cost + resultFor(trade).payout, 0);
}
const airlineMark = (airline) => `<span class="airline-mark ${airline}">${icon(airline)}</span>`;
const route = (flight) => `<span class="route-text">${flight.origin}${icon("i-arrow")}MSY</span>`;
const arrivalText = (delay) => delay === null ? "ETA pending" : delay === 0 ? "On time" : `${Math.abs(delay)}m ${delay > 0 ? "late" : "early"}`;
function arrivalLabel(flight, elapsed) {
  if (flight.actualOn == null) return arrivalText(estimate(flight, elapsed));
  const difference = flight.actualOn - flight.scheduledOn;
  if (difference === 0) return "On time";
  const magnitude = Math.abs(difference);
  const minutes = Math.floor(magnitude / minute);
  const seconds = (magnitude % minute) / 1000;
  const duration = seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
  return `${duration} ${difference > 0 ? "late" : "early"}`;
}
const statuses = {scheduled:"Scheduled", airborne:"In flight", arrived:"Landed", void:"Voided"};
function setText(selector, value) { $(selector).textContent = value; }
function setPressed(selector, property, value) {
  $$(selector).forEach((button) => button.setAttribute("aria-pressed", String(button.dataset[property] === value)));
}

function renderBoard(clock) {
  const {elapsed} = clock;
  const rows = marketFlights().filter((flight) =>
    (selectedAirline === "all" || selectedAirline === flight.airline) &&
    (selectedStatus === "all" || selectedStatus === statusFor(flight, elapsed)));
  const board = $("#flight-board");
  const focused = board.contains(document.activeElement) ? document.activeElement : null;
  const context = focused ? {flight:focused.dataset.flight, choice:focused.dataset.choice} : null;
  board.innerHTML = rows.map((flight) => {
    const status = statusFor(flight, elapsed);
    const delay = estimate(flight, elapsed);
    const price = quote(flight, "late", 30, elapsed);
    const flightKey = keyFor(flight);
    const closed = status === "arrived" ? "Settled" : status === "void" ? "Voided" :
      price === null && flight.closeAt > Date.now() ? "Odds paused" : "Closed";
    const prices = !tradable(flight, elapsed) ? `<span class="closed-label">${closed}</span>` :
      `<div class="price-pair"><button class="price-chip over" type="button" data-flight="${flightKey}" data-choice="over" aria-label="${flight.id} over 30 minutes late at ${price} cents">${price}¢</button><button class="price-chip under" type="button" data-flight="${flightKey}" data-choice="under" aria-label="${flight.id} under 30 minutes late at ${100 - price} cents">${100 - price}¢</button></div>`;
    const arrival = flight.actualOn ?? flight.estimatedOn;
    const arrivalClock = arrival ? `<small class="estimate-time">${landingTime.format(arrival)}</small>` : "";
    return `<tr class="${keyFor(flight) === keyFor(selectedFlight) ? "selected" : ""}">
      <td><button class="flight-name" type="button" data-flight="${flightKey}" aria-pressed="${keyFor(flight) === keyFor(selectedFlight)}">${airlineMark(flight.airline)}<span><b>${flight.id}</b><small>${airlines[flight.airline]}</small></span></button></td>
      <td>${route(flight)}</td><td><span class="delay-pip ${delay <= 5 ? "good" : ""}">${status === "void" ? "—" : arrivalLabel(flight, elapsed)}</span>${arrivalClock}</td>
      <td>Late · 30m</td><td>${prices}</td></tr>`;
  }).join("") || '<tr><td colspan="5" class="no-flights">No flights match these filters.</td></tr>';
  if (context) [...board.querySelectorAll("button")].find((button) =>
    button.dataset.flight === context.flight && button.dataset.choice === context.choice)?.focus({preventScroll:true});
  setText("#airborne-count", marketFlights().filter((flight) => statusFor(flight, elapsed) === "airborne").length);
  const open = marketFlights().filter((flight) => tradable(flight, elapsed)).length;
  setText("#market-count", open);
  const isLive = marketSource === "live";
  $("#volume-stat").hidden = isLive;
  setText("#airborne-label", isLive ? "In the air" : "In the air · demo");
  const feedLabel = {
    connecting:"Connecting to live schedules…",
    unconfigured:"Live markets need a FlightAware connection.",
    stale:"Live status is unavailable. Trading is paused.",
    live:liveMarkets.updatedAt ? "FlightAware · Updated " + utc(liveMarkets.updatedAt) : "FlightAware"
  };
  setText("#market-feed-status", isLive ? feedLabel[liveMarkets.status] : "New Orleans arrivals · Demo odds");
  setText("#total-volume", "$" + (flights.reduce((sum, flight) => sum + flight.volume, 0) / 1000).toFixed(1) + "K");
  renderBoardCombinations(rows,clock);
}

const boardTabs = $$("[data-board-tab]");
const boardBundlePanel = $("#board-bundles");
const boardParlayFlights = $("#parlay-board-flights");
let boardCombinedMarkup = {bundles:"",parlays:""};

function replaceBoardMarkup(tab, panel, markup, focusKey) {
  if (boardCombinedMarkup[tab] === markup) return;
  const focused = panel.contains(document.activeElement) ? document.activeElement : null;
  panel.innerHTML = markup;
  boardCombinedMarkup[tab] = markup;
  if (focused) {
    const replacement = [...panel.querySelectorAll("button")].find((button) =>
      !button.disabled && button.dataset[focusKey] === focused.dataset[focusKey] &&
      button.dataset.boardSide === focused.dataset.boardSide);
    (replacement ?? $("#board-tab-" + tab)).focus({preventScroll:true});
  }
}

function renderBoardCombinations(rows, clock) {
  if (boardTab === "bundles") {
    const markup = Object.keys(airlines).map((airline) => {
      const draft = {...bundleTrade(clock,airline),market:"late",line:30};
      const count = draft.legs.length;
      const prices = ["over","under"].map((side) => {
        const price = positionPrice({...draft,side},clock);
        return `<button type="button" class="price-chip ${side}" data-board-airline="${airline}" data-board-side="${side}"
          aria-label="${shortAirlines[airline]} bundle, all ${side} 30 minutes late" ${price === null || price === 0 ? "disabled" : ""}>
          ${side === "over" ? "Over" : "Under"} ${price === null ? "—" : price + "¢"}</button>`;
      }).join("");
      return `<article class="board-bundle"><div class="board-bundle-head">${airlineMark(airline)}<div><b>${shortAirlines[airline]}</b>
        <small>${count} eligible ${count === 1 ? "flight" : "flights"} · Late 30m</small></div></div>
        <div class="price-pair">${prices}</div></article>`;
    }).join("");
    replaceBoardMarkup("bundles",boardBundlePanel,markup,"boardAirline");
  }
  if (boardTab === "parlays") {
    const draft = parlayDraft(clock);
    setText("#parlay-board-count", draft.legs.length ? `${draft.legs.length} ${draft.legs.length === 1 ? "pick" : "picks"} selected` :
      "Choose a flight and add an outcome from the ticket.");
    const markup = rows.filter((flight) => tradable(flight,clock.elapsed)).map((flight) => {
      const included = draft.legs.some((leg) => (leg.key ?? leg.flight) === keyFor(flight));
      return `<button type="button" class="parlay-board-flight" data-board-pick="${keyFor(flight)}">${airlineMark(flight.airline)}
        <span><b>${flight.id}</b><small>${airlines[flight.airline]}</small></span>
        <span class="board-pick">${included ? "Edit pick" : icon("i-plus")}</span></button>`;
    }).join("") || '<p class="portfolio-empty">No eligible flights match these filters.</p>';
    replaceBoardMarkup("parlays",boardParlayFlights,markup,"boardPick");
  }
}

function activateBoardTab(tab, updateTicket = true) {
  boardTab = tab;
  for (const button of boardTabs) {
    const active = button.dataset.boardTab === tab;
    button.setAttribute("aria-selected",String(active));
    button.tabIndex = active ? 0 : -1;
    document.getElementById(button.getAttribute("aria-controls")).hidden = !active;
  }
  $("#airline-filters").hidden = tab === "bundles";
  $("#status-filter").parentElement.hidden = tab === "bundles";
  if (updateTicket) {
    ticketScope = {flights:"flight", bundles:"bundle", parlays:"parlay"}[tab];
    viewedPosition = null;
    sourceSelected = true;
    setPressed("[data-ticket-scope]","ticketScope",ticketScope);
    showTicketError();
  }
  render();
}

function revealTicket() {
  const ticket = $("#ticket");
  if (ticket.getBoundingClientRect().top < 0 || ticket.getBoundingClientRect().bottom > innerHeight) {
    ticket.scrollIntoView({block:"start"});
  }
  $("#ticket-title").focus({preventScroll:true});
}

for (const [index,button] of boardTabs.entries()) {
  button.addEventListener("click", () => activateBoardTab(button.dataset.boardTab));
  button.addEventListener("keydown", (event) => {
    const destinations = {ArrowLeft:(index + boardTabs.length - 1) % boardTabs.length,
      ArrowRight:(index + 1) % boardTabs.length, Home:0, End:boardTabs.length - 1};
    const next = boardTabs[destinations[event.key]];
    if (!next) return;
    event.preventDefault();
    activateBoardTab(next.dataset.boardTab);
    next.focus();
  });
}
boardBundlePanel.addEventListener("click", (event) => {
  const action = event.target.closest("[data-board-airline]");
  if (!action) return;
  bundleAirline = action.dataset.boardAirline;
  ticketScope = "bundle";
  viewedPosition = null;
  applyContract({market:"late",line:30,side:action.dataset.boardSide});
  setPressed("[data-ticket-scope]","ticketScope",ticketScope);
  showTicketError();
  renderTicket(demoClock());
  revealTicket();
});
boardParlayFlights.addEventListener("click", (event) => {
  const action = event.target.closest("[data-board-pick]");
  if (!action) return;
  const flight = marketFlights().find((item) => keyFor(item) === action.dataset.boardPick);
  const pick = parlayDraft(demoClock()).legs.find((item) => (item.key ?? item.flight) === action.dataset.boardPick);
  selectFlight(flight,pick);
  revealTicket();
});
$("#parlay-board-review").addEventListener("click", () => {
  activateBoardTab("parlays");
  revealTicket();
});

function bundleFlights(airline, clock) {
  return marketFlights().filter((flight) => flight.airline === airline && tradable(flight,clock.elapsed));
}

function bundleTrade(clock, airline = bundleAirline) {
  return {
    airline, flight:shortAirlines[airline] + " bundle", cycle:clock.cycle, market, line, side,
    legs:bundleFlights(airline,clock).map(flightReference)
  };
}

function parlayDraft(clock) {
  const draft = parlayDrafts[marketSource];
  if (marketSource === "demo" && draft.startsAt !== clock.startsAt) {
    draft.startsAt = clock.startsAt;
    draft.legs = [];
  }
  return draft;
}

function parlayTrade(clock) {
  return {parlay:true, flight:"Custom parlay", cycle:clock.cycle, legs:[...parlayDraft(clock).legs]};
}

function combinedPrice(prices) {
  if (prices.length < 2 || prices.includes(null)) return null;
  if (prices.includes(0)) return 0;
  const combined = prices.reduce((probability, cents) => probability * cents / 100,1);
  return Math.max(1,Math.round(combined * 100));
}

function tradeOutcome(trade) {
  if (trade.parlay) return "All picks must win";
  if (trade.market === "ontime") {
    if (trade.legs) return trade.side === "over" ? "All on time" : "All outside on-time window";
    return (trade.side === "over" ? "Yes" : "No") + " · On time";
  }
  const direction = trade.legs ? "All " + trade.side : trade.side === "over" ? "Over" : "Under";
  return `${direction} ${trade.line}m ${trade.market}`;
}

function contractPrice(trade, offered) {
  return offered === null ? null : trade.side === "over" ? offered : 100 - offered;
}

function flightReference(flight) {
  return flight.key ? {flight:flight.id,key:flight.key} : {flight:flight.id,demo:flight};
}

function demoFlightForLeg(trade,leg) {
  if (leg.demo) return leg.demo;
  const legacy = legacyFlights.find((flight) => flight.id === leg.flight);
  return legacy ? {...legacy,demoStart:account.epoch + trade.cycle * cycleDuration} : null;
}

function priceForLeg(trade, leg, clock) {
  const flight = leg.key ? liveMarkets.flights.find((item) => item.key === leg.key) : demoFlightForLeg(trade,leg);
  const elapsed = leg.key ? clock.elapsed : (Date.now() - (flight?.demoStart ?? clock.startsAt)) / minute;
  const pick = trade.parlay ? leg : trade;
  return tradable(flight,elapsed) ? contractPrice(pick,quote(flight,pick.market,pick.line,elapsed)) : null;
}

function positionPrice(trade, clock) {
  if (resultFor(trade).status !== "open") return null;
  if (!trade.legs) return priceForLeg(trade,trade,clock);
  const results = trade.legs.map((leg) => legResult(trade,leg));
  if (results.includes("lost")) return 0;
  return combinedPrice(trade.legs.map((leg,index) => results[index] === "won" ? 100 : priceForLeg(trade,leg,clock)));
}

function renderParlayLegs(trade, locked, clock) {
  const list = $("#parlay-legs");
  const markup = trade.legs.map((leg) => {
    const outcome = locked ? legResult(trade,leg) : "open";
    const price = priceForLeg(trade,leg,clock);
    const status = {won:"Won",lost:"Lost",void:"Voided"}[outcome] ?? (price === null ? "—" : price + "¢");
    return `<li>${airlineMark(leg.airline)}<div class="flight-info"><b>${leg.flight}</b><small>${tradeOutcome(leg)}</small></div><span class="leg-odds">${status}</span>${locked ? "" :
      `<button type="button" class="icon-button remove-pick" data-remove-pick="${leg.key ?? leg.flight}" aria-label="Remove ${leg.flight} from parlay">${icon("i-close")}</button>`}</li>`;
  }).join("");
  if (markup === parlayMarkup) return;
  const focused = list.contains(document.activeElement) ? document.activeElement.dataset.removePick : null;
  list.innerHTML = markup;
  parlayMarkup = markup;
  if (focused) {
    const next = [...list.querySelectorAll("[data-remove-pick]")].find((button) => button.dataset.removePick === focused);
    (next ?? $("#parlay-find-flight")).focus({preventScroll:true});
  }
}

function renderTicket(clock) {
  const flight = selectedFlight;
  const bundle = ticketScope === "bundle";
  const parlay = ticketScope === "parlay";
  const combined = bundle || parlay;
  const locked = combined && viewedPosition ? tradeById(viewedPosition) : null;
  const draft = locked ?? (bundle ? bundleTrade(clock) : parlay ? parlayTrade(clock) : null);
  const form = $("#trade-form");
  const available = balance();
  for (const selector of ["#header-balance", "#ticket-balance", "#portfolio-balance"]) setText(selector, money(available));
  form.hidden = !combined && !flight;
  $("#bundle-fields").hidden = !bundle;
  $("#parlay-fields").hidden = !parlay;
  $("#parlay-add").hidden = combined;
  $("#market-types").hidden = parlay;
  $("#sides").hidden = parlay;
  $("#bundle-multiplier-row").hidden = !combined;
  $("#new-bundle").hidden = !bundle || !locked;
  $("#new-parlay").hidden = !parlay || !locked;
  $("#parlay-find-flight").hidden = Boolean(locked);
  if (form.hidden) {
    setText("#ticket-flight","No flight selected");
    setText("#quote-status","Choose a flight to see its odds.");
    return;
  }

  const status = !combined ? statusFor(flight,clock.elapsed) : null;
  let overPrice = null;
  let underPrice = null;
  let parlayPrice = null;
  let quoteStatus;
  if (parlay) {
    const length = draft.legs.length;
    $("#ticket-flight").innerHTML = `<div class="flight-info"><b>Custom parlay</b><small>${marketSource === "live" ? "Live" : "Demo"} flights into New Orleans</small></div><span class="ticket-tag">${locked ? "Position" : "Parlay"}</span>`;
    setText("#parlay-leg-count",`${length} ${length === 1 ? "pick" : "picks"}`);
    renderParlayLegs(draft,locked,clock);
    parlayPrice = positionPrice(draft,clock);
    quoteStatus = locked ? "The picks in this position are locked." : length < 2 ?
      "Choose at least two flights. Each flight can appear once." : parlayPrice === null ?
      "One or more picks are unavailable. Review your picks." :
      `Combined price ${parlayPrice}¢ per contract · Every pick must win.`;
  } else if (bundle) {
    const legs = draft.legs;
    const label = legs.length + (legs.length === 1 ? " flight" : " flights");
    $("#bundle-airline").value = draft.airline;
    $("#bundle-airline").disabled = Boolean(locked);
    setText("#bundle-leg-count",locked ? label + " in this position" : label + " on this board");
    $("#bundle-leg-list").innerHTML = legs.map((leg) => `<span class="bundle-leg">${leg.flight}</span>`).join("");
    $("#ticket-flight").innerHTML = `${airlineMark(draft.airline)}<div class="flight-info"><b>${draft.flight}</b><small>All eligible arrivals into New Orleans</small></div><span class="ticket-tag">${locked ? "Position" : "Bundle"}</span>`;
    overPrice = locked?.side === "under" ? null : positionPrice({...draft,side:"over"},clock);
    underPrice = locked?.side === "over" ? null : positionPrice({...draft,side:"under"},clock);
    quoteStatus = locked ? "The flights in this position are locked." : legs.length < 2 ?
      "A bundle needs at least two eligible flights." : "Every listed flight must hit the selected outcome.";
  } else {
    const offered = tradable(flight,clock.elapsed) ? quote(flight,market,line,clock.elapsed) : null;
    overPrice = offered;
    underPrice = contractPrice({side:"under"},offered);
    $("#ticket-flight").innerHTML = `${airlineMark(flight.airline)}<div class="flight-info"><b>${flight.id}</b><small>${airportNames[flight.origin] ?? flight.origin} to New Orleans</small></div><span class="flight-status ${status === "airborne" ? "in-flight" : ""}"><i></i>${statuses[status]}</span>`;
    quoteStatus = isLiveMarket(flight) ?
      status === "arrived" ? `Touchdown ${landingTime.format(flight.actualOn)} · ${arrivalLabel(flight,clock.elapsed)}` :
      status === "void" ? "Cancelled or diverted flight. Paper positions refunded." :
      `Scheduled touchdown ${landingTime.format(flight.scheduledOn)} · ${offered !== null ? "Live ETA odds" : "Odds paused"}` :
      "Simulated odds · Paper settlement";
  }

  const quantity = $("#contracts").valueAsNumber;
  const price = parlay ? parlayPrice : side === "over" ? overPrice : underPrice;
  const ready = Number.isInteger(quantity) && quantity >= 1 && quantity <= 10000;
  const onTime = market === "ontime";
  $("#line-field").hidden = parlay || onTime;
  $("#parlay-add").disabled = combined || overPrice === null;
  const existingPick = !combined && parlayDraft(clock).legs.some((leg) => (leg.key ?? leg.flight) === keyFor(flight));
  $("#parlay-add").innerHTML = `${icon("i-plus")} ${existingPick ? "Update parlay pick" : "Add pick to parlay"}`;
  $("#delay-line").disabled = Boolean(locked);
  $("#contracts").disabled = Boolean(locked);
  for (const button of $$("[data-market], .side, #add-contract, #subtract-contract")) button.disabled = Boolean(locked);
  setText("#line-label",market === "early" ? "Early by" : "Late by");
  setText("#over-label",bundle ? onTime ? "All on time" : "All over" : onTime ? "Yes" : "Over");
  setText("#under-label",bundle ? onTime ? "All off schedule" : "All under" : onTime ? "No" : "Under");
  setText("#over-price",overPrice === null ? "—" : overPrice + "¢");
  setText("#under-price",underPrice === null ? "—" : underPrice + "¢");
  setText("#ticket-cost",locked ? money(locked.cost) : ready && price !== null ? money(quantity * price) : "—");
  setText("#ticket-payout",locked ? money(locked.quantity * 100) : ready && (!combined || price !== null) ? money(quantity * 100) : "—");
  const entry = locked ? locked.cost / locked.quantity : price;
  setText("#bundle-multiplier",entry > 0 ? (100 / entry).toFixed(2) + "×" : "—");
  const submit = $(".trade-button");
  submit.disabled = Boolean(locked) || price === null || price === 0 || submitting;
  const result = locked ? "Viewing position" : status === "arrived" ? "Market settled" : status === "void" ? "Market voided" : "Trading paused";
  submit.innerHTML = submitting ? "Checking latest price…" : !submit.disabled ?
    `Place paper trade ${icon("i-arrow")}` : result;
  setText("#quote-status",quoteStatus);
  setPressed("[data-choice].side","choice",side);
  setPressed("[data-market]","market",market);
}

function profitClass(cents) { return cents > 0 ? "gain" : cents < 0 ? "loss" : ""; }
function profit(cents) { return signedDollars.format(cents / 100); }
function idForTrade(trade, index) { return trade.id ?? "legacy-" + index; }
function tradeById(id) { return account.trades.find((trade,index) => idForTrade(trade,index) === id); }
function positionMarketButton(trade, id) {
  return `<button class="position-market" type="button" data-view-position="${id}" aria-label="View ${trade.flight} ${tradeOutcome(trade)} market"><strong>${trade.flight}</strong>${icon("i-up-right")}</button>`;
}
const positionList = $("#position-list");
const portfolioList = $("#positions");
let positionMarkup = "";
let portfolioMarkup = "";

function renderPositions(clock) {
  const open = account.trades.map((trade,index) => ({trade, id:idForTrade(trade,index)}))
    .filter(({trade}) => resultFor(trade).status === "open").reverse();
  const quoteData = open.map(({trade,id}) => ({trade,id,price:positionPrice(trade,clock)}));
  const summary = $("#open-position-pnl");
  const fullyPriced = quoteData.every(({price}) => price !== null);
  const totalProfit = quoteData.reduce((sum, {trade,price}) => sum + (price === null ? 0 : trade.quantity * price - trade.cost), 0);
  setText("#open-position-count",open.length);
  $("#open-position-total").hidden = open.length === 0;
  summary.className = fullyPriced ? profitClass(totalProfit) : "";
  summary.textContent = fullyPriced ? profit(totalProfit) : "—";

  const markup = quoteData.map(({trade,id,price}) => {
    const value = price === null ? null : price * trade.quantity;
    const change = value === null ? null : value - trade.cost;
    const pending = pendingCloses.has(id);
    const current = price === null ? "—" : price + "¢";
    const entry = trade.cost / trade.quantity;
    const action = price === null || price === 0 ? `<span class="position-paused">${price === 0 ? "Waiting for settlement" : "Quote unavailable"}</span>` :
      `<button class="close-position" type="button" data-close-position="${id}" data-price="${price}" aria-label="Close ${trade.flight} ${tradeOutcome(trade)} position" ${pending ? "disabled" : ""}>${pending ? "Closing…" : "Close"}</button>`;
    return `<article class="position-list-row" data-position-market="${id}" aria-label="${trade.flight} ${tradeOutcome(trade)}">
      <div class="position-identity">${positionMarketButton(trade,id)}<small>${tradeOutcome(trade)}${trade.legs ? ` · ${trade.legs.length} flights` : ""} · ${trade.quantity} ${trade.quantity === 1 ? "contract" : "contracts"} · ${isLiveTrade(trade) ? "Live" : "Demo"}</small></div>
      <dl class="position-mark">
        <div><dt>Entry odds</dt><dd>${entry}¢</dd></div>
        <div><dt>Current odds</dt><dd>${current}</dd></div>
        <div><dt>Value</dt><dd>${value === null ? "—" : money(value)}</dd></div>
        <div><dt>Unrealized P&amp;L</dt><dd class="${change === null ? "" : profitClass(change)}">${change === null ? "—" : profit(change)}</dd></div>
      </dl>
      ${action}
    </article>`;
  }).join("") || '<p class="portfolio-empty">Open a paper trade to track its odds and value here.</p>';
  if (markup === positionMarkup) return;
  updatePositionList(positionList, markup, $("#open-positions-title"));
  positionMarkup = markup;
}

function updatePositionList(list, markup, fallback) {
  const focused = list.contains(document.activeElement) ? document.activeElement : null;
  list.innerHTML = markup;
  if (!focused) return;
  const sameButton = [...list.querySelectorAll("button")].find((button) => !button.disabled &&
    ((focused.dataset.viewPosition && button.dataset.viewPosition === focused.dataset.viewPosition) ||
      (focused.dataset.closePosition && button.dataset.closePosition === focused.dataset.closePosition)));
  (sameButton ?? fallback).focus({preventScroll:true});
}

function renderPortfolio() {
  const markup = account.trades.map((trade,index) => ({trade, id:idForTrade(trade,index)})).reverse().map(({trade,id}) => {
    const result = resultFor(trade);
    const open = result.status === "open";
    const moneyDetails = open ? `Cost ${money(trade.cost)}` :
      `<span class="${profitClass(result.payout - trade.cost)}">${profit(result.payout - trade.cost)} realized P&amp;L</span>`;
    const label = result.status === "closed" ? `Closed · ${money(result.payout)}` : result.label;
    const name = open ? positionMarketButton(trade,id) : `<b>${trade.flight}</b>`;
    return `<div class="position" ${open ? `data-position-market="${id}"` : ""}><div>${name}<small>${tradeOutcome(trade)} · ${trade.quantity} contracts · ${isLiveTrade(trade) ? "Live" : "Demo"}</small></div><div><b>${label}</b><small>${moneyDetails}</small></div></div>`;
  }).join("") || '<p class="portfolio-empty">Your paper positions will appear here.</p>';
  if (markup === portfolioMarkup) return;
  updatePositionList(portfolioList, markup, $("#portfolio button"));
  portfolioMarkup = markup;
}

function openPositionMarket(id) {
  const trade = tradeById(id);
  if (!trade || resultFor(trade).status !== "open") return;
  const panel = $("#portfolio");
  if (panel.open) panel.close();
  if (trade.legs) {
    sourceSelected = true;
    ticketScope = trade.parlay ? "parlay" : "bundle";
    viewedPosition = id;
    if (!trade.parlay) {
      bundleAirline = trade.airline;
      applyContract(trade);
    }
    setPressed("[data-ticket-scope]","ticketScope",ticketScope);
    positionFeedback("");
    chooseMarketSource(isLiveTrade(trade) ? "live" : "demo");
    $("#ticket").scrollIntoView({block:"start"});
    $("#ticket-title").focus({preventScroll:true});
    return;
  }
  const flight = trade.key ? liveMarkets.flights.find((item) => item.key === trade.key) :
    flights.find((item) => item.id === trade.flight && item.demoStart === trade.demo?.demoStart);
  if (!flight) {
    positionFeedback(trade.key ? "This flight market is temporarily unavailable." :
      "This position is from an earlier demo set. You can still close it while a quote is available.");
    $("#open-positions").scrollIntoView({block:"nearest"});
    $("#open-positions-title").focus({preventScroll:true});
    return;
  }

  sourceSelected = true;
  positionFeedback("");
  selectFlight(flight,trade);
  $("#ticket").scrollIntoView({block:"start"});
  $("#ticket-title").focus({preventScroll:true});
}

async function fetchContractQuote(trade, closing = false) {
  if (trade.legs) {
    const params = new URLSearchParams({airline:trade.airline,type:trade.market,line:trade.line,side:trade.side,closing:closing ? 1 : 0});
    for (const leg of trade.legs) {
      params.append("leg",trade.parlay ? [leg.key,leg.market,leg.line,leg.side].join(":") : leg.key);
    }
    const endpoint = trade.parlay ? "/api/parlay-quote?" : "/api/bundle-quote?";
    const response = await fetch(endpoint + params,{signal:AbortSignal.timeout(15000)});
    if (!response.ok) throw new Error("Combined quote unavailable");
    const {prices} = await response.json();
    if (prices === null) return null;
    if (!Array.isArray(prices) || prices.length !== trade.legs.length ||
        prices.some((price) => !Number.isInteger(price) || price < 1 || price > 100)) throw new Error("Invalid combined quote");
    return combinedPrice(prices);
  }
  const params = new URLSearchParams({flight:trade.key, type:trade.market, line:trade.line});
  const response = await fetch("/api/market-quote?" + params, {signal:AbortSignal.timeout(15000)});
  if (!response.ok) throw new Error("Quote unavailable");
  const {price} = await response.json();
  if (price !== null && (!Number.isInteger(price) || price < 1 || price > 99)) throw new Error("Invalid quote");
  return contractPrice(trade, price);
}

function positionFeedback(message) {
  const feedback = $("#position-feedback");
  feedback.textContent = message;
  feedback.hidden = !message;
}

for (const list of [positionList, portfolioList]) list.addEventListener("click", (event) => {
  if (event.target.closest("[data-close-position]")) return;
  const row = event.target.closest("[data-position-market]");
  if (row) openPositionMarket(row.dataset.positionMarket);
});

positionList.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-close-position]");
  if (!button) return;
  const id = button.dataset.closePosition;
  if (pendingCloses.has(id)) return;
  const trade = tradeById(id);
  if (!trade) return;
  const shownPrice = positionPrice(trade,demoClock());
  if (shownPrice === null || shownPrice === 0 || shownPrice !== Number(button.dataset.price)) {
    renderPositions(demoClock());
    return positionFeedback(shownPrice === null ? "This position cannot be closed without an active quote." :
      "The odds moved. Review the updated value before closing.");
  }

  pendingCloses.add(id);
  positionFeedback("");
  renderPositions(demoClock());
  try {
    if (isLiveTrade(trade)) {
      const verified = await fetchContractQuote(trade,true);
      if (verified !== shownPrice) {
        await loadMarkets();
        return positionFeedback(verified === null ? "Closing is paused for this position." : "The odds moved. Review the updated value before closing.");
      }
    }
    const changed = await updateAccount(() => {
      const current = tradeById(id);
      if (!current || positionPrice(current,demoClock()) !== shownPrice) return false;
      current.closed = {price:shownPrice, at:Date.now()};
      return true;
    });
    positionFeedback(changed ?
      `${trade.flight} closed for ${money(shownPrice * trade.quantity)}. Realized P&L ${profit(shownPrice * trade.quantity - trade.cost)}.` :
      "This position or quote has changed. Review your open positions.");
  } catch {
    positionFeedback("The close quote could not be verified. Try again when quotes are available.");
  } finally {
    pendingCloses.delete(id);
    render();
  }
});

function showTicketError(message = "") {
  const error = $("#ticket-error");
  error.hidden = message === "";
  error.textContent = message;
}
function applyContract(contract) {
  market = contract.market;
  line = contract.line;
  side = contract.side;
  $("#delay-line").value = String(line);
}
function selectFlight(flight, contract) {
  if (!flight) return;
  ticketScope = "flight";
  viewedPosition = null;
  setPressed("[data-ticket-scope]","ticketScope",ticketScope);
  selectedFlight = flight;
  marketSource = isLiveMarket(flight) ? "live" : "demo";
  setPressed("[data-market-source]", "marketSource", marketSource);
  if (!isLiveMarket(flight)) selectedPaper = flight;
  if (contract) applyContract(contract);
  if (isLiveMarket(flight)) {
    selectedLive = flight.callsign;
    if (layer !== "live") selectLayer("live");
  } else if (layer !== "paper") selectLayer("paper");
  showTicketError();
  render();
}
$("#flight-board").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-flight]");
  if (!button) return;
  const choice = button.dataset.choice;
  const contract = choice ? {market:"late", line:30, side:choice} : null;
  selectFlight(marketFlights().find((flight) => keyFor(flight) === button.dataset.flight), contract);
  if (contract && matchMedia("(max-width:820px)").matches) $("#ticket").scrollIntoView({block:"start"});
});
$("#airline-filters").addEventListener("click", (event) => {
  const button = event.target.closest("[data-airline]");
  if (!button) return;
  selectedAirline = button.dataset.airline;
  setPressed("[data-airline]", "airline", selectedAirline);
  renderBoard(demoClock());
});
$("#status-filter").addEventListener("change", (event) => {
  selectedStatus = event.target.value;
  renderBoard(demoClock());
});
for (const link of $$(".nav a")) link.addEventListener("click", () => {
  $$(".nav a").forEach((item) => item.removeAttribute("aria-current"));
  link.setAttribute("aria-current", "location");
});
for (const button of $$("[data-ticket-scope]")) button.addEventListener("click", () => {
  ticketScope = button.dataset.ticketScope;
  sourceSelected = true;
  viewedPosition = null;
  if (ticketScope === "bundle") bundleAirline = selectedAirline === "all" ? selectedFlight?.airline ?? bundleAirline : selectedAirline;
  setPressed("[data-ticket-scope]","ticketScope",ticketScope);
  showTicketError();
  activateBoardTab({flight:"flights",bundle:"bundles",parlay:"parlays"}[ticketScope],false);
});
$("#bundle-airline").addEventListener("change", (event) => {
  bundleAirline = event.target.value;
  showTicketError();
  renderTicket(demoClock());
});
$("#new-bundle").addEventListener("click", () => {
  viewedPosition = null;
  showTicketError();
  renderTicket(demoClock());
  $("#bundle-airline").focus({preventScroll:true});
});
$("#parlay-add").addEventListener("click", () => {
  const clock = demoClock();
  const flight = selectedFlight;
  if (!tradable(flight,clock.elapsed)) return showTicketError("This flight is unavailable for a parlay.");
  const draft = parlayDraft(clock);
  const pick = {...flightReference(flight),airline:flight.airline,market,line,side};
  const previous = draft.legs.findIndex((leg) => (leg.key ?? leg.flight) === keyFor(flight));
  if (previous === -1) draft.legs.push(pick);
  else draft.legs[previous] = pick;
  ticketScope = "parlay";
  sourceSelected = true;
  viewedPosition = null;
  setPressed("[data-ticket-scope]","ticketScope",ticketScope);
  showTicketError();
  activateBoardTab("parlays",false);
  $("#parlay-find-flight").focus({preventScroll:true});
});
$("#parlay-find-flight").addEventListener("click", () => {
  activateBoardTab("parlays",false);
  $("#markets").scrollIntoView({block:"start"});
  const target = $(".parlay-board-flight") ?? $("#board-tab-parlays");
  target.focus({preventScroll:true});
});
$("#parlay-legs").addEventListener("click", (event) => {
  const remove = event.target.closest("[data-remove-pick]");
  if (!remove || viewedPosition) return;
  const clock = demoClock();
  const draft = parlayDraft(clock);
  draft.legs = draft.legs.filter((leg) => (leg.key ?? leg.flight) !== remove.dataset.removePick);
  showTicketError();
  renderTicket(clock);
});
$("#new-parlay").addEventListener("click", () => {
  viewedPosition = null;
  showTicketError();
  renderTicket(demoClock());
  $("#parlay-find-flight").focus({preventScroll:true});
});
for (const button of $$("[data-market], .side")) button.addEventListener("click", () => {
  market = button.dataset.market ?? market;
  side = button.dataset.choice ?? side;
  showTicketError();
  renderTicket(demoClock());
});
$("#delay-line").addEventListener("change", (event) => {
  line = Number(event.target.value);
  showTicketError();
  renderTicket(demoClock());
});
const contracts = $("#contracts");
contracts.addEventListener("input", () => {
  showTicketError();
  renderTicket(demoClock());
});
for (const [selector, change] of [["#add-contract", 1], ["#subtract-contract", -1]]) {
  $(selector).addEventListener("click", () => {
    contracts.value = Math.min(10000, Math.max(1, (contracts.valueAsNumber || 0) + change));
    contracts.dispatchEvent(new Event("input"));
  });
}
for (const button of $$("[data-portfolio]")) button.addEventListener("click", () => {
  renderPortfolio();
  $("#portfolio").showModal();
});
$("#trade-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (submitting) return;
  const clock = demoClock();
  const flight = selectedFlight;
  const bundle = ticketScope === "bundle";
  const parlay = ticketScope === "parlay";
  const combined = bundle || parlay;
  if (combined && viewedPosition) return;
  if (!combined && !tradable(flight,clock.elapsed)) return showTicketError("Trading is paused for this flight.");
  const quantity = contracts.valueAsNumber;
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10000) return showTicketError("Enter 1–10,000 whole contracts.");
  const selection = bundle ? bundleTrade(clock) : parlay ? parlayTrade(clock) :
    {...flightReference(flight),cycle:clock.cycle,market,line,side};
  const trade = {id:crypto.randomUUID(),quantity,...selection};
  const entryPrice = positionPrice(trade,clock);
  if (entryPrice === null || entryPrice === 0) {
    return showTicketError(combined ? "At least two eligible flights are required." : "Trading is paused for this flight.");
  }
  trade.cost = quantity * entryPrice;

  submitting = true;
  renderTicket(clock);
  try {
    if (isLiveTrade(trade)) {
      const price = await fetchContractQuote(trade);
      if (price !== entryPrice) {
        await loadMarkets();
        return showTicketError(price === null ? (combined ? "One or more flights are unavailable. Review your picks." : "Trading is paused for this flight.") : "Odds moved. Review the new price and submit again.");
      }
    }
    const accepted = await updateAccount(() => {
      const current = demoClock();
      if ((!isLiveTrade(trade) && clock.startsAt !== current.startsAt) ||
          (bundle && marketFlights().filter((item) => item.airline === trade.airline && tradable(item,current.elapsed))
            .map(keyFor).sort().join(",") !== trade.legs.map((leg) => leg.key ?? leg.flight).sort().join(",")) ||
          entryPrice !== positionPrice(trade,current) || trade.cost > balance()) return false;
      account.trades.push(trade);
      return true;
    });
    if (!accepted) {
      return showTicketError(trade.cost > balance() ? "Your paper balance is too low for this trade." : "This market or quote has changed. Review the ticket and try again.");
    }
    showTicketError();
    positionFeedback("");
    const toast = $("#toast");
    toast.innerHTML = `${icon("i-check")} Paper trade placed · ${quantity} ${quantity === 1 ? "contract" : "contracts"} on ${trade.flight}`;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.hidden = true; }, 4500);
  } catch {
    showTicketError(isLiveTrade(trade) ? "The live quote could not be verified. Try again once the feed is back." : "The paper trade could not be saved. Try again.");
  } finally {
    submitting = false;
    render();
  }
});
window.addEventListener("storage", (event) => {
  if (event.key === storageKey) { account = readAccount(); render(); }
});

const canvas = $("#map-canvas");
const ctx = canvas.getContext("2d");
const frame = $("#map");
const markers = $("#map-markers");
const paperPins = new Map();
const livePins = new Map();
const view = {zoom:1, dx:0, dy:0, width:1, height:1};
const cityLabels = [
  ["DALLAS", -96.80,32.78], ["HOUSTON", -95.37,29.76], ["LITTLE ROCK", -92.29,34.75],
  ["MEMPHIS", -90.05,35.15], ["ATLANTA", -84.39,33.75], ["CHARLOTTE", -80.84,35.23],
  ["NASHVILLE", -86.78,36.16], ["JACKSON", -90.18,32.30], ["MOBILE", -88.04,30.70],
  ["PENSACOLA", -87.22,30.42], ["TAMPA", -82.46,27.95], ["MIAMI", -80.19,25.76],
  ["BILOXI", -88.89,30.39], ["BATON ROUGE", -91.14,30.45], ["GULF OF MEXICO", -89.3,27.23]
];

function project(lon, lat) {
  const liveLayer = layer === "live";
  const center = liveLayer ? msY : [-89.2,33.4];
  const lonSpan = liveLayer ? 5.6 : 26.5;
  const latSpan = liveLayer ? 4.1 : 16.8;
  const aspectFit = Math.min(1, view.width / 550);
  return [
    view.width * (.5 + (lon - center[0]) * view.zoom / (lonSpan * aspectFit)) + view.dx,
    view.height * (.5 - (lat - center[1]) * view.zoom / latSpan) + view.dy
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
function routePoint(flight, fraction) {
  const [x,y] = flight.start;
  const [endX,endY] = msY;
  const arc = Math.sin(fraction * Math.PI) * Math.min(.8, Math.abs(endX - x) * .1);
  return [x + (endX - x) * fraction, y + (endY - y) * fraction + arc];
}
function mapRoute(flight, progress, current) {
  ctx.beginPath();
  linePath(Array.from({length:27}, (_, index) => routePoint(flight, index / 26)));
  ctx.setLineDash(current ? [5,4] : [2,5]);
  ctx.strokeStyle = current ? "#c5ef5eb0" : "#91b39a60";
  ctx.lineWidth = current ? 1.6 : .9;
  ctx.stroke();
  ctx.setLineDash([]);
  if (current && progress > 0) {
    ctx.beginPath();
    linePath(Array.from({length:20}, (_, index) => routePoint(flight, progress * index / 19)));
    ctx.strokeStyle = "#c5ef5e";
    ctx.lineWidth = 2.1;
    ctx.stroke();
  }
}

function pin(id, pinned, isLive, airline) {
  const collection = isLive ? livePins : paperPins;
  if (!collection.has(id)) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "map-pin" + (isLive ? " live-flight" : "");
    button.innerHTML = `${icon("i-plane")}<span class="pin-label"></span>`;
    button.querySelector(".pin-label").textContent = id;
    button.addEventListener("click", () => {
      if (isLive) { selectedLive = id; renderRadar(demoClock()); }
      else {
        if (marketSource !== "demo") chooseMarketSource("demo");
        selectFlight(flights.find((flight) => flight.id === id));
      }
    });
    collection.set(id, button);
    markers.append(button);
  }
  const button = collection.get(id);
  if (airline) button.dataset.carrier = airline;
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

function renderRadar(clock) {
  const {width, height} = view;
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = "#12221d";
  ctx.fillRect(0, 0, width, height);
  geography(flightMapData.land, "#23372f", "#546a58");
  geography(flightMapData.states, null, "#526b5a");
  ctx.strokeStyle = "#8bac9418";
  ctx.lineWidth = .8;
  const grid = layer === "live" ? .5 : 2;
  for (let lon = -120; lon <= -70; lon += grid) {
    ctx.beginPath(); linePath([[lon,19],[lon,49]]); ctx.stroke();
  }
  for (let lat = 19; lat <= 49; lat += grid) {
    ctx.beginPath(); linePath([[-120,lat],[-70,lat]]); ctx.stroke();
  }

  const [mx,my] = project(...msY);
  const rings = layer === "live" ? [.35,.75,1.25] : [.55,1.15,1.85];
  for (const radius of rings) {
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
    if (layer === "paper" && ["BILOXI","BATON ROUGE","MOBILE","PENSACOLA"].includes(name)) continue;
    if (layer === "live" && name === "GULF OF MEXICO") continue;
    const [x,y] = project(lon,lat);
    ctx.fillStyle = name.startsWith("GULF") ? "#81a59e" : "#aec0ad";
    if (!name.startsWith("GULF")) ctx.fillRect(x-1,y-1,2,2);
    ctx.fillText(name,x+4,y-4);
  }
  if (layer === "paper") {
    for (const button of livePins.values()) button.hidden = true;
    const currentIds = new Set(flights.map((flight) => flight.id));
    for (const [id,button] of paperPins) if (!currentIds.has(id)) {
      button.remove();
      paperPins.delete(id);
    }
    const lineup = flights.slice().sort((a,b) => Number(a === selectedPaper) - Number(b === selectedPaper));
    for (const flight of lineup) {
      const status = statusFor(flight, clock.elapsed);
      const fraction = Math.min(1, Math.max(0, (clock.elapsed - flight.departed) / (flight.arrives - flight.departed)));
      const current = flight === selectedPaper;
      mapRoute(flight, fraction, current);
      const button = pin(flight.id, current, false, flight.airline);
      const [x,y] = project(...routePoint(flight,fraction));
      const [nextX,nextY] = project(...routePoint(flight, fraction + .01));
      const heading = Math.atan2(nextX-x, y-nextY) * 180 / Math.PI;
      placePin(button,x,y,heading,`${shortAirlines[flight.airline]} ${flight.id}, ${airportNames[flight.origin] ?? flight.origin} to New Orleans, ${statuses[status]}`);
      if (!current && status !== "airborne") button.hidden = true;
    }
  } else {
    for (const button of paperPins.values()) button.hidden = true;
    const displayed = new Set();
    const colors = getComputedStyle(frame);
    const carriers = Object.fromEntries(Object.keys(airlines).map((airline) => [
      airline,colors.getPropertyValue("--radar-" + airline).trim()
    ]));
    for (const aircraft of live.aircraft) {
      const [x,y] = project(aircraft.lon, aircraft.lat);
      if (aircraft.inbound || aircraft.id === selectedLive) {
        const button = pin(aircraft.id, aircraft.id === selectedLive, true, aircraft.provider);
        placePin(button,x,y,aircraft.heading,`${aircraft.provider ? shortAirlines[aircraft.provider] + " " : ""}${aircraft.callsign}, ${Math.round(aircraft.distance)} nautical miles from New Orleans`);
        displayed.add(aircraft.id);
      } else {
        ctx.save();
        ctx.translate(x,y);
        ctx.rotate(aircraft.heading * Math.PI / 180);
        ctx.fillStyle = carriers[aircraft.provider] || "#a6c7bf";
        ctx.beginPath();
        ctx.moveTo(0,-5); ctx.lineTo(1,-1); ctx.lineTo(5,2); ctx.lineTo(1,1);
        ctx.lineTo(0,5); ctx.lineTo(-1,1); ctx.lineTo(-5,2); ctx.lineTo(-1,-1);
        ctx.closePath(); ctx.fill();
        ctx.restore();
      }
    }
    for (const [id, button] of livePins) if (!displayed.has(id)) {
      button.remove();
      livePins.delete(id);
    }
  }

  ctx.fillStyle = "#d5f383";
  ctx.beginPath(); ctx.arc(mx,my,4,0,Math.PI*2); ctx.fill();
  ctx.strokeStyle = "#203821";
  ctx.lineWidth = 1.2; ctx.stroke();
  ctx.font = "bold 11px monospace";
  ctx.textAlign = "right";
  ctx.fillText("MSY",mx-9,my+4);

  const telemetryItem = ([label,value,style = ""]) =>
    `<div><span class="telemetry-label">${label}</span><strong class="${style}">${value}</strong></div>`;
  let telemetry;
  if (layer === "paper") {
    const flight = selectedPaper;
    const delay = estimate(flight, clock.elapsed);
    const airborne = statusFor(flight, clock.elapsed) === "airborne";
    telemetry = [
      ["Flight",flight.id], ["Route",`${flight.origin} → MSY`],
      ["Altitude",airborne ? `${count.format(flight.altitude)} ft` : "—"],
      ["Speed",airborne ? `${flight.speed} kt` : "—"],
      ["Est. arrival",arrivalText(delay),delay > 5 ? "delay-warn" : "delay-good"]
    ];
  } else {
    const aircraft = live.aircraft.find((item) => item.id === selectedLive);
    telemetry = [
      ["Feed",live.status === "live" ? "ADS-B live" : live.status === "stale" ? "Last fix" : "ADS-B"],
      ["Coverage","125 NM · MSY"],
      ["Aircraft",aircraft?.callsign ?? live.aircraft.length],
      ["Altitude",aircraft ? `${count.format(aircraft.altitude)} ft` : "—"],
      ["Distance",aircraft ? `${Math.round(aircraft.distance)} NM` : "—"]
    ];
  }
  $("#telemetry").innerHTML = telemetry.map(telemetryItem).join("");
}

function resizeRadar() {
  view.width = frame.clientWidth || 1;
  view.height = frame.clientHeight || 1;
  const scale = Math.min(devicePixelRatio || 1, 2);
  canvas.width = Math.round(view.width * scale);
  canvas.height = Math.round(view.height * scale);
  ctx.setTransform(scale,0,0,scale,0,0);
  renderRadar(demoClock());
}
new ResizeObserver(resizeRadar).observe(frame);

function selectLayer(target) {
  layer = target;
  Object.assign(view, {zoom:1, dx:0, dy:0});
  setPressed("[data-layer]", "layer", layer);
  $("#radar-tag").innerHTML = layer === "paper" ? "<i></i> Paper flights" :
    `<i></i> ${live.status === "live" ? "ADS-B live" : live.status === "stale" ? "Last snapshot" : "ADS-B"}`;
  $("#other-traffic-legend").hidden = layer !== "live";
  renderRadar(demoClock());
}
for (const button of $$("[data-layer]")) button.addEventListener("click", () => selectLayer(button.dataset.layer));
for (const button of $$("[data-zoom]")) button.addEventListener("click", () => {
  view.zoom = Math.min(3, Math.max(.7, view.zoom * (button.dataset.zoom === "1" ? 1.25 : .8)));
  renderRadar(demoClock());
});
$("[data-reset-map]").addEventListener("click", () => {
  Object.assign(view, {zoom:1, dx:0, dy:0});
  renderRadar(demoClock());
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
  renderRadar(demoClock());
});
for (const name of ["pointerup","pointercancel","lostpointercapture"]) canvas.addEventListener(name, () => { drag = null; });

function parseAircraft(row) {
  if (!row || typeof row !== "object" || typeof row.hex !== "string") return null;
  const callsign = typeof row.flight === "string" ? row.flight.trim().toUpperCase() : "";
  const provider = {DAL:"delta", UAL:"united", AAL:"american"}[callsign.slice(0,3)];
  const altitude = row.alt_baro;
  const distance = row.dst;
  const track = row.track;
  const direction = row.dir;
  if (!/^[A-Z0-9]{2,8}$/.test(callsign) || !/^[~a-f0-9]{6,7}$/i.test(row.hex) ||
      ![row.lon, row.lat, altitude, distance, track, direction, row.seen_pos].every(Number.isFinite) ||
      row.seen_pos > 60 || distance > 125 || altitude < 100) return null;
  const fromPlane = (direction + 180) % 360;
  const angle = Math.abs((track - fromPlane + 540) % 360 - 180);
  const inbound = Boolean(provider && (distance < 18 || angle < 47) &&
    altitude <= Math.min(13000, 1900 + distance * 170) && (row.baro_rate ?? row.geom_rate ?? 0) <= 500);
  return {id:callsign, callsign, provider, altitude, distance, heading:track, lon:row.lon, lat:row.lat, inbound};
}

function renderLiveBoard() {
  const incoming = live.aircraft.filter((plane) => plane.inbound);
  const nearby = live.aircraft.filter((plane) => plane.provider);
  const visible = (incoming.length ? incoming : nearby).slice(0,6);
  const status = {
    connecting:"Connecting to the live ADS-B feed…",
    live: incoming.length ? "Likely arrivals inferred from position, heading and altitude." :
      nearby.length ? "No likely arrivals in this snapshot. Showing nearby Delta, United and American traffic." :
      "No Delta, United or American aircraft in the latest snapshot.",
    stale:"Feed unavailable. Showing the last aircraft snapshot.",
    offline:location.protocol === "file:" ? "Live data requires the Runway preview server." : "ADS-B feed unavailable. Runway will retry automatically."
  };
  const timestamp = live.fetchedAt ? ` Updated ${utc(live.fetchedAt)}.` : "";
  setText("#feed-status", status[live.status] + timestamp);
  $("#live-arrivals").innerHTML = visible.map((plane) => `<li><button type="button" data-live-flight="${plane.id}">${airlineMark(plane.provider)}<span><b>${plane.callsign}</b>${airlines[plane.provider]}</span><span class="live-details">${Math.round(plane.distance)} NM</span>${icon("i-up-right")}</button></li>`).join("");
  if (layer === "live") {
    $("#radar-tag").innerHTML = `<i></i> ${live.status === "live" ? "ADS-B live" : live.status === "stale" ? "Last snapshot" : "ADS-B"}`;
    renderRadar(demoClock());
  }
}
$("#live-arrivals").addEventListener("click", (event) => {
  const button = event.target.closest("[data-live-flight]");
  if (!button) return;
  selectedLive = button.dataset.liveFlight;
  selectLayer("live");
  $("#radar").scrollIntoView({block:"nearest"});
});

async function loadLive() {
  if (location.protocol === "file:") {
    live.status = "offline";
    renderLiveBoard();
    return;
  }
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
  } catch {
    live.status = live.fetchedAt ? "stale" : "offline";
  }
  renderLiveBoard();
}

function chooseMarketSource(source) {
  marketSource = source;
  setPressed("[data-market-source]", "marketSource", source);
  selectedFlight = source === "demo" ? selectedPaper :
    liveMarkets.flights.find((flight) => flight.tradable) ?? liveMarkets.flights[0] ?? null;
  if (source === "live") {
    selectedLive = selectedFlight?.callsign ?? null;
    selectLayer("live");
  } else selectLayer("paper");
  showTicketError();
  render();
}

for (const button of $$("[data-market-source]")) button.addEventListener("click", () => {
  sourceSelected = true;
  viewedPosition = null;
  chooseMarketSource(button.dataset.marketSource);
});

async function loadMarkets() {
  const request = ++marketRequest;
  if (location.protocol === "file:") {
    liveMarkets.status = "unconfigured";
    render();
    return;
  }
  try {
    const result = await fetch("/api/markets", {signal:AbortSignal.timeout(17000)});
    if (!result.ok) throw new Error("Market feed unavailable");
    const snapshot = await result.json();
    if (!Array.isArray(snapshot.flights)) throw new Error("Invalid market snapshot");
    if (request !== marketRequest) return;
    liveMarkets = snapshot;
    const pendingLegs = (trades) => trades.filter((trade) => !trade.closed).flatMap((trade) => trade.legs ?? [trade])
      .filter((leg) => !leg.resolution && leg.key && snapshot.settlements[leg.key]);
    if (pendingLegs(account.trades).length) await updateAccount(() => {
      const pending = pendingLegs(account.trades);
      for (const leg of pending) leg.resolution = snapshot.settlements[leg.key];
      return pending.length > 0;
    });
    if (request !== marketRequest) return;
    if (!sourceSelected && marketSource === "demo" && snapshot.status === "live" && snapshot.flights.length) {
      chooseMarketSource("live");
      return;
    }
    if (marketSource === "live") {
      const previousKey = keyFor(selectedFlight);
      selectedFlight = snapshot.flights.find((flight) => keyFor(flight) === keyFor(selectedFlight)) ??
        snapshot.flights.find((flight) => flight.tradable) ?? snapshot.flights[0] ?? null;
      if (keyFor(selectedFlight) !== previousKey) selectedLive = selectedFlight?.callsign ?? null;
    }
  } catch {
    if (request !== marketRequest) return;
    liveMarkets.status = "stale";
  }
  render();
}

function render() {
  const clock = demoClock();
  rollDemoFlights(clock);
  renderBoard(clock);
  renderTicket(clock);
  renderPositions(clock);
  renderRadar(clock);
  if ($("#portfolio").open) renderPortfolio();
}
render();
loadLive();
loadMarkets();
setInterval(loadLive, 180000);
setInterval(loadMarkets, 15000);
setInterval(render, 7000);
function updateClock() { setText("#radar-clock", utc(Date.now())); }
updateClock();
setInterval(updateClock, 1000);
