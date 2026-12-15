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
const airportNames = {ATL:"Atlanta", CLT:"Charlotte", IAH:"Houston", DFW:"Dallas–Fort Worth", ORD:"Chicago", MIA:"Miami", DTW:"Detroit", DEN:"Denver"};
const flights = [
  {id:"DL 482", airline:"delta", origin:"ATL", start:[-84.43,33.64], departed:-52, arrives:11, delay:43, est:42, volume:24800, altitude:15800, speed:322},
  {id:"UA 1278", airline:"united", origin:"IAH", start:[-95.34,29.98], departed:-36, arrives:22, delay:3, est:6, volume:15600, altitude:25300, speed:395},
  {id:"AA 1834", airline:"american", origin:"DFW", start:[-97.04,32.90], departed:-47, arrives:26, delay:-20, est:-18, volume:12600, altitude:33200, speed:427},
  {id:"AA 2189", airline:"american", origin:"CLT", start:[-80.94,35.21], departed:-56, arrives:16, delay:34, est:31, volume:10200, altitude:24100, speed:410},
  {id:"UA 2336", airline:"united", origin:"ORD", start:[-87.91,41.98], departed:-54, arrives:34, delay:-7, est:-9, volume:8400, altitude:34700, speed:440},
  {id:"DL 2145", airline:"delta", origin:"DTW", start:[-83.36,42.21], departed:-53, arrives:30, delay:9, est:12, volume:6700, altitude:36000, speed:435},
  {id:"AA 1961", airline:"american", origin:"MIA", start:[-80.28,25.80], departed:7, arrives:41, delay:-12, est:-10, volume:3600, altitude:15500, speed:310},
  {id:"UA 1662", airline:"united", origin:"DEN", start:[-104.67,39.86], departed:10, arrives:44, delay:21, est:19, volume:2300, altitude:30000, speed:400}
];
const storageKey = "runway-paper-markets-v1";
const freshAccount = () => ({epoch:Date.now(), trades:[]});

function readAccount(fallback = freshAccount()) {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey));
    if (Number.isFinite(saved?.epoch) && saved.epoch <= Date.now() && Array.isArray(saved.trades)) return saved;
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

let selectedFlight = flights[0];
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

function tradable(flight, elapsed) {
  if (!flight) return false;
  return isLiveMarket(flight) ? liveMarkets.status === "live" && flight.tradable && Date.now() < flight.closeAt :
    statusFor(flight, elapsed) !== "arrived";
}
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
  const elapsed = Math.max(0, now - account.epoch);
  const cycle = Math.floor(elapsed / cycleDuration);
  return {cycle, elapsed:(elapsed % cycleDuration) / minute};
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
function settlesAt(trade) {
  const flight = flights.find((item) => item.id === trade.flight);
  return account.epoch + trade.cycle * cycleDuration + (flight?.arrives ?? 0) * minute;
}
function resultFor(trade) {
  if (trade.closed) {
    return {status:"closed", label:"Closed", payout:trade.closed.price * trade.quantity};
  }
  const resolution = trade.key ? trade.resolution ?? liveMarkets.settlements[trade.key] :
    Date.now() >= settlesAt(trade) ? {status:"landed",delayMs:flights.find((flight) => flight.id === trade.flight).delay * minute} : null;
  if (!resolution) return {status:"open", label:"Open", payout:0};
  if (resolution.status === "void") return {status:"void", label:"Voided · Refunded", payout:trade.cost};
  const delay = resolution.delayMs / minute;
  const result = trade.key ? (trade.market === "ontime" ? resolution.overWins.ontime : resolution.overWins[trade.market][trade.line]) :
    trade.market === "ontime" ? Math.abs(delay) <= 5 : (trade.market === "early" ? -delay : delay) > trade.line;
  const won = result === (trade.side === "over");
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
}

function renderTicket(clock) {
  const flight = selectedFlight;
  const form = $("#trade-form");
  const available = balance();
  for (const selector of ["#header-balance", "#ticket-balance", "#portfolio-balance"]) setText(selector, money(available));
  form.hidden = !flight;
  if (!flight) {
    setText("#ticket-flight", "No flight selected");
    setText("#quote-status", "Choose a flight to see its odds.");
    return;
  }
  const status = statusFor(flight, clock.elapsed);
  const quantity = $("#contracts").valueAsNumber;
  const offered = quote(flight, market, line, clock.elapsed);
  const price = offered === null ? null : side === "over" ? offered : 100 - offered;
  const ready = Number.isInteger(quantity) && quantity >= 1 && quantity <= 10000;
  const onTime = market === "ontime";
  $("#ticket-flight").innerHTML = `${airlineMark(flight.airline)}<div class="flight-info"><b>${flight.id}</b><small>${airportNames[flight.origin] ?? flight.origin} to New Orleans</small></div><span class="flight-status ${status === "airborne" ? "in-flight" : ""}"><i></i>${statuses[status]}</span>`;
  $("#line-field").hidden = onTime;
  setText("#line-label", market === "early" ? "Early by" : "Late by");
  setText("#over-label", onTime ? "Yes" : "Over");
  setText("#under-label", onTime ? "No" : "Under");
  const displayOdds = offered !== null && tradable(flight, clock.elapsed);
  setText("#over-price", displayOdds ? offered + "¢" : "—");
  setText("#under-price", displayOdds ? 100 - offered + "¢" : "—");
  setText("#ticket-cost", ready && displayOdds ? money(quantity * price) : "—");
  setText("#ticket-payout", ready ? money(quantity * 100) : "—");
  const submit = $(".trade-button");
  submit.disabled = !displayOdds || submitting;
  const resultLabel = status === "arrived" ? "Market settled" : status === "void" ? "Market voided" : "Trading paused";
  submit.innerHTML = submitting ? "Checking latest price…" : displayOdds ?
    `Place paper trade ${icon("i-arrow")}` : resultLabel;
  setText("#quote-status", isLiveMarket(flight) ?
    status === "arrived" ? `Touchdown ${landingTime.format(flight.actualOn)} · ${arrivalLabel(flight,clock.elapsed)}` :
    status === "void" ? "Cancelled or diverted flight. Paper positions refunded." :
    `Scheduled touchdown ${landingTime.format(flight.scheduledOn)} · ${displayOdds ? "Live ETA odds" : "Odds paused"}` :
    "Simulated odds · Paper settlement");
  setPressed("[data-choice].side", "choice", side);
  setPressed("[data-market]", "market", market);
}

function tradeOutcome(trade) {
  if (trade.market === "ontime") return (trade.side === "over" ? "Yes" : "No") + " · On time";
  return `${trade.side === "over" ? "Over" : "Under"} ${trade.line}m ${trade.market}`;
}

function contractPrice(trade, offered) {
  return offered === null ? null : trade.side === "over" ? offered : 100 - offered;
}

function flightForTrade(trade, clock) {
  return trade.key ? liveMarkets.flights.find((item) => item.key === trade.key) :
    flights.find((item) => item.id === trade.flight && trade.cycle === clock.cycle);
}

function positionPrice(trade, clock) {
  if (resultFor(trade).status !== "open") return null;
  const flight = flightForTrade(trade, clock);
  if (!tradable(flight, clock.elapsed)) return null;
  return contractPrice(trade, quote(flight, trade.market, trade.line, clock.elapsed));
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
    const action = price === null ? '<span class="position-paused">Quote unavailable</span>' :
      `<button class="close-position" type="button" data-close-position="${id}" data-price="${price}" aria-label="Close ${trade.flight} ${tradeOutcome(trade)} position" ${pending ? "disabled" : ""}>${pending ? "Closing…" : "Close"}</button>`;
    return `<article class="position-list-row" data-position-market="${id}" aria-label="${trade.flight} ${tradeOutcome(trade)}">
      <div class="position-identity">${positionMarketButton(trade,id)}<small>${tradeOutcome(trade)} · ${trade.quantity} ${trade.quantity === 1 ? "contract" : "contracts"} · ${trade.key ? "Live flight" : "Demo"}</small></div>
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
    return `<div class="position" ${open ? `data-position-market="${id}"` : ""}><div>${name}<small>${tradeOutcome(trade)} · ${trade.quantity} contracts · ${trade.key ? "Live flight" : "Demo"}</small></div><div><b>${label}</b><small>${moneyDetails}</small></div></div>`;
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
  const flight = flightForTrade(trade,demoClock());
  if (!flight) {
    positionFeedback("This flight market is temporarily unavailable.");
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

async function fetchContractQuote(trade) {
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
  if (shownPrice !== Number(button.dataset.price)) {
    renderPositions(demoClock());
    return positionFeedback(shownPrice === null ? "This position cannot be closed without an active quote." :
      "The odds moved. Review the updated value before closing.");
  }

  pendingCloses.add(id);
  positionFeedback("");
  renderPositions(demoClock());
  try {
    if (trade.key) {
      const verified = await fetchContractQuote(trade);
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
function selectFlight(flight, contract) {
  if (!flight) return;
  selectedFlight = flight;
  marketSource = isLiveMarket(flight) ? "live" : "demo";
  setPressed("[data-market-source]", "marketSource", marketSource);
  if (!isLiveMarket(flight)) selectedPaper = flight;
  if (contract) {
    market = contract.market;
    line = contract.line;
    side = contract.side;
    $("#delay-line").value = String(line);
  }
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
  if (!tradable(flight,clock.elapsed)) return showTicketError("Trading is paused for this flight.");
  const quantity = contracts.valueAsNumber;
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10000) return showTicketError("Enter 1–10,000 whole contracts.");
  const trade = {id:crypto.randomUUID(), flight:flight.id, cycle:clock.cycle, market, line, side, quantity};
  const entryPrice = contractPrice(trade,quote(flight,market,line,clock.elapsed));
  if (entryPrice === null) return showTicketError("Trading is paused for this flight.");
  trade.cost = quantity * entryPrice;
  if (isLiveMarket(flight)) trade.key = flight.key;

  submitting = true;
  renderTicket(clock);
  try {
    if (trade.key) {
      const price = await fetchContractQuote(trade);
      if (price !== entryPrice) {
        await loadMarkets();
        return showTicketError(price === null ? "Trading is paused for this flight." : "Odds moved. Review the new price and submit again.");
      }
    }
    const accepted = await updateAccount(() => {
      const current = demoClock();
      const marketFlight = trade.key ? liveMarkets.flights.find((item) => item.key === trade.key) : flight;
      if (!tradable(marketFlight,current.elapsed) || (!trade.key && trade.cycle !== current.cycle) ||
          entryPrice !== contractPrice(trade,quote(marketFlight,trade.market,trade.line,current.elapsed)) || trade.cost > balance()) return false;
      account.trades.push(trade);
      return true;
    });
    if (!accepted) {
      return showTicketError(trade.cost > balance() ? "Your paper balance is too low for this trade." : "This market or quote has changed. Review the ticket and try again.");
    }
    showTicketError();
    positionFeedback("");
    const toast = $("#toast");
    toast.innerHTML = `${icon("i-check")} Paper trade placed · ${quantity} ${quantity === 1 ? "contract" : "contracts"} on ${flight.id}`;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.hidden = true; }, 4500);
  } catch {
    showTicketError(trade.key ? "The live quote could not be verified. Try again once the feed is back." : "The paper trade could not be saved. Try again.");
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

function pin(id, pinned, isLive) {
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
    const lineup = flights.slice().sort((a,b) => Number(a === selectedPaper) - Number(b === selectedPaper));
    for (const flight of lineup) {
      const status = statusFor(flight, clock.elapsed);
      const fraction = Math.min(1, Math.max(0, (clock.elapsed - flight.departed) / (flight.arrives - flight.departed)));
      const current = flight === selectedPaper;
      mapRoute(flight, fraction, current);
      const button = pin(flight.id, current, false);
      const [x,y] = project(...routePoint(flight,fraction));
      const [nextX,nextY] = project(...routePoint(flight, fraction + .01));
      const heading = Math.atan2(nextX-x, y-nextY) * 180 / Math.PI;
      placePin(button,x,y,heading,`${flight.id}, ${airportNames[flight.origin] ?? flight.origin} to New Orleans, ${statuses[status]}`);
      if (!current && status !== "airborne") button.hidden = true;
    }
  } else {
    for (const button of paperPins.values()) button.hidden = true;
    const displayed = new Set();
    for (const aircraft of live.aircraft) {
      const [x,y] = project(aircraft.lon, aircraft.lat);
      if (aircraft.inbound || aircraft.id === selectedLive) {
        const button = pin(aircraft.id, aircraft.id === selectedLive, true);
        placePin(button,x,y,aircraft.heading,`${aircraft.callsign}, ${Math.round(aircraft.distance)} nautical miles from New Orleans`);
        displayed.add(aircraft.id);
      } else {
        ctx.save();
        ctx.translate(x,y);
        ctx.rotate(aircraft.heading * Math.PI / 180);
        ctx.fillStyle = "#a6c7bf";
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
  setText("#primary-legend", layer === "paper" ? "Selected route" : "Likely inbound");
  setText("#secondary-legend", layer === "paper" ? "Paper flights" : "Nearby traffic");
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
    const needsResolution = (trade) => !trade.closed && !trade.resolution && trade.key && snapshot.settlements[trade.key];
    if (account.trades.some(needsResolution)) await updateAccount(() => {
      const pending = account.trades.filter(needsResolution);
      for (const trade of pending) trade.resolution = snapshot.settlements[trade.key];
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
