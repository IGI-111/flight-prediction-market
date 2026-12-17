// Runway's markets: the flight board, trade ticket and positions of
// flight_markets.aleo. Flight data and the market mirror come from the publisher; pool
// state before a trade is read from the chain; the wallet (chain.js) signs.
//
// A trade is two wallet approvals, like Shield Swap: the swap, then the claim that turns
// its output into a private record. Swaps waiting for their claim are kept in this
// browser's storage under "runway-chain-pending-v1".

import {
  MARKET_DELAY, MARKET_GATE, OPEN, OUT_SHARES, SETTLED_NO, SETTLED_YES, SIDE_NO, SIDE_YES, VOID, exitPlan, fromMicro, marketKind,
  MARKET_CAROUSEL, carouselName, marketQuestion, parseMarket, parsePosition, parseSwapOutput, quoteBuy, quoteSell, randomField, redeemValue, sideNames,
  sidePrice, toMicro, withSlippage,
} from "./runway-chain-math.mjs";

const $ = (selector) => document.querySelector(selector);
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const icon = (name) => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const wallet = () => window.runwayChain;
// Rounding leaves records worth a few millionths of a USDCx; they are not worth listing.
const DUST = 1000n;
const PENDING_KEY = "runway-chain-pending-v1";
const airlineNames = {DL:"Delta Air Lines", UA:"United Airlines", AA:"American Airlines", WN:"Southwest", NK:"Spirit Airlines", B6:"JetBlue Airways", F9:"Frontier Airlines", AS:"Alaska Airlines", G4:"Allegiant Air", MX:"Breeze Airways", SY:"Sun Country", AC:"Air Canada", BA:"British Airways"};
const airlineMarks = {DL:"delta", UA:"united", AA:"american", WN:"southwest", MX:"breeze"};
const statusLabels = {scheduled:"Scheduled", on_time:"On time", delayed:"Delayed", early:"Early", departed:"Departed", arrived:"Arrived", cancelled:"Cancelled", diverted:"Diverted"};
const localTime = new Intl.DateTimeFormat("en-US", {timeZone:"America/Chicago", hour:"numeric", minute:"2-digit"});
const percent = (price) => price === null ? "—" : Math.round(price * 100) + "%";
// Amounts in the market token's base units (USDCx has 6 decimals, like microcredits).
const symbol = () => view.config?.token?.symbol ?? "USDCx";
const money = (micro, digits = 2) => fromMicro(micro, digits) + " " + symbol();
const newField = () => randomField(crypto.getRandomValues(new Uint8Array(30)));

// The board's airline filter (an IATA code, or null for every airline), kept across visits.
function savedAirline() {
  try { return localStorage.getItem("runway-airline") || null; } catch { return null; }
}
const view = {
  base: null, nodeBase: null, config: null, status: "connecting",
  kind: "A", flights: [], allFlights: [], selected: null, market: null, airline: savedAirline(),
  tab: "buy", side: SIDE_YES, shares: [], positions: [], busy: "", note: "",
};

// ------------------------------------------------------------------ data

async function getJson(url, options) {
  const response = await fetch(url, {signal: AbortSignal.timeout(20000), ...options});
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(body?.error ?? `${response.status} from ${url}`);
  return body;
}
const api = (path, options) => getJson(view.base + path, options);

// The publisher serves this page, so its API is on the same origin. Chain reads go to the
// Aleo node it uses.
async function findPublisher() {
  try {
    const config = await getJson("/api/config");
    if (!config?.market_program_id || !config?.token) return false;
    view.base = "";
    view.config = config;
    view.nodeBase = config.endpoint.replace(/\/$/, "");
    wallet()?.setConfig(config);
    return true;
  } catch {
    return false;
  }
}

// A mapping value of the market program as plaintext, or null when the key is absent.
function mapping(name, key, program = view.config.market_program_id) {
  return getJson(`${view.nodeBase}/${view.config.network}/program/${program}/mapping/${name}/${key}`);
}

// The board lists markets, several per flight (delay, baggage carousel, gate change);
// `view.selected` is a market id.
const listed = (flight) => flight?.markets ?? [];
const selectedRow = () => view.flights.flatMap(listed).find((row) => row.market_id === view.selected) ?? null;
const selectedFlight = () => view.flights.find((flight) => listed(flight).some((row) => row.market_id === view.selected)) ?? null;
const rowById = (id) => view.allFlights.flatMap(listed).find((row) => row.market_id === id) ?? null;
const names = (row) => sideNames(row ?? {});
const sideName = (row, side) => side === SIDE_YES ? names(row).yes : names(row).no;
const stateLabel = (row, state) => state === VOID ? "Voided" : `Settled · ${sideName(row, state === SETTLED_YES ? SIDE_YES : SIDE_NO)}`;
const mirrored = (row) => ({yes_pool: BigInt(row.yes_pool), no_pool: BigInt(row.no_pool), state: row.state});

// Tells the radar (runway.js) which flights can be bet on right now, arrivals and departures.
function publishBettable(boards) {
  const flights = [];
  for (const [kind, rows] of Object.entries(boards)) for (const flight of rows) {
    // The radar shows the chance of a delay, so only delay markets go there.
    const row = listed(flight).find((market) => marketKind(market).kind === MARKET_DELAY) ?? null;
    if (!row || row.state !== OPEN || flight.result) continue;
    const market = mirrored(row);
    if (market.yes_pool === 0n || market.no_pool === 0n) continue;
    flights.push({kind, flight_key: flight.flight_key, airline: flight.airline, number: flight.flight_number, city: flight.city, late: sidePrice(market, SIDE_YES)});
  }
  window.dispatchEvent(new CustomEvent("runway-bettable", {detail: flights}));
  // Every flight on the board, market or not, so the radar can draw any one's route.
  const board = Object.entries(boards).flatMap(([kind, rows]) => rows.map((flight) =>
    ({kind, flight_key: flight.flight_key, airline: flight.airline, number: flight.flight_number, city: flight.city})));
  window.dispatchEvent(new CustomEvent("runway-board", {detail: board}));
}

async function loadFlights() {
  try {
    if (!view.config && !(await findPublisher())) throw new Error("publisher offline");
    const [arrivals, departures] = await Promise.all([api("/api/flights?kind=A"), api("/api/flights?kind=D")]);
    view.flights = (view.kind === "D" ? departures : arrivals).filter((flight) => listed(flight).length);
    view.allFlights = [...arrivals, ...departures];
    publishBettable({A: arrivals, D: departures});
    view.status = "ready";
    if (!selectedRow()) view.selected = boardRows()[0]?.rows[0].market_id ?? null;
    await loadMarket();
  } catch {
    view.status = "offline";
  }
  render();
}

// Fresh pool state of the selected market, straight from the chain.
async function loadMarket() {
  const selected = view.selected;
  const row = selectedRow();
  if (view.market?.id !== row?.market_id) view.market = null;
  if (!row) return;
  let market;
  try {
    const plaintext = await mapping("markets", `${row.market_id}u64`);
    market = plaintext ? {...parseMarket(plaintext), id: row.market_id} : null;
  } catch {
    market = {...mirrored(row), lp_supply: 0n, id: row.market_id, stale: true};
  }
  // The selection may have moved on while this was loading.
  if (view.selected === selected) view.market = market;
}

// The selected flight's market, freshly read, for an action that is about to spend money.
async function freshMarket() {
  await loadMarket();
  const row = selectedRow();
  if (!view.market || view.market.stale || view.market.id !== row?.market_id) throw new Error("The market could not be read from the chain. Try again.");
  return view.market;
}

function readPending() {
  try { return JSON.parse(localStorage.getItem(PENDING_KEY)) ?? []; } catch { return []; }
}
function writePending(list) {
  try { localStorage.setItem(PENDING_KEY, JSON.stringify(list)); } catch {}
}
function forgetPending(nonce) { writePending(readPending().filter((item) => item.nonce !== nonce)); }

async function loadHoldings() {
  if (!wallet()?.address || !view.config) { view.shares = []; view.positions = []; return; }
  try {
    const [shares, nfts] = await Promise.all([wallet().records("Share"), wallet().records("PositionNFT")]);
    view.shares = shares.filter((record) => record.fields.amount).map((record) => ({
      input: record.input,
      market_id: Number(record.fields.market_id.replace(/u64$/, "")),
      side: Number(record.fields.side.replace(/u8$/, "")),
      amount: BigInt(record.fields.amount.replace(/u64$/, "")),
    })).filter((share) => share.amount >= DUST);
    view.positions = (await Promise.all(nfts.map(async (record) => {
      const id = record.fields.position_id.replace(/field$/, "");
      const plaintext = await mapping("positions", `${id}field`).catch(() => null);
      return plaintext ? {input: record.input, id, ...parsePosition(plaintext)} : null;
    }))).filter((position) => position && position.lp + position.owed_yes + position.owed_no >= DUST);
    view.note = "";
  } catch (error) {
    view.note = "The wallet did not return your records: " + error.message;
  }
}

// Fresh state of any market, for selling, redeeming and collecting.
async function marketState(id) {
  return {...parseMarket(await mapping("markets", `${id}u64`)), id};
}

function flightLabel(marketId) {
  const flight = view.allFlights.find((item) => item.markets.some((market) => market.market_id === marketId));
  return flight ? `${flight.airline} ${flight.flight_number} · ${marketQuestion(rowById(marketId))}` : `Market ${marketId}`;
}

// --------------------------------------------------------------- actions

function fail(message) {
  view.busy = "";
  $("#chain-error").textContent = message;
  $("#chain-error").hidden = false;
  render();
}

// Sends one transaction and waits until the wallet reports it final.
async function send(label, fn, inputs, program) {
  view.busy = `${label}: approve in your wallet…`;
  render();
  const id = await wallet().execute(fn, inputs, program);
  view.busy = `${label}: proving and confirming…`;
  render();
  const result = await wallet().waitForTx(id);
  if (!result.ok) throw new Error(`${label} ${result.status}${result.error ? ": " + result.error : ""}`);
  return result;
}

async function until(check, tries = 30) {
  for (let attempt = 0; attempt < tries; attempt++) {
    const value = await check().catch(() => null);
    if (value) return value;
    await sleep(3000);
  }
  return null;
}

// The blinding factor slot for a new swap: derived by the wallet, or a factor kept here.
function issueFactor() {
  const derived = wallet().blindingInput("issue");
  return derived ? {input: derived, kept: null} : (() => { const factor = newField(); return {input: factor, kept: factor}; })();
}

// Second step of every swap: turn the stored output into a private record.
async function claim(pending) {
  const stored = await until(() => mapping("swap_outputs", pending.nonce), pending.fresh ? 30 : 1);
  if (!stored) {
    forgetPending(pending.nonce);
    throw new Error("The swap did not go through, so there is nothing to claim. Nothing was charged beyond the fee.");
  }
  const output = parseSwapOutput(stored);
  const factor = wallet().blindingInput("resolve", output.blinded) ?? pending.factor;
  if (!factor) throw new Error("This swap was made with another wallet setup; claim it from there.");
  if (output.kind === OUT_SHARES) {
    await send("Claim", "claim_shares", [factor, pending.nonce, `${output.market_id}u64`, `${output.side}u8`, `${output.amount}u64`]);
  } else {
    await send("Claim", "claim_usdcx", [factor, pending.nonce, `${output.amount}u64`]);
  }
  await until(async () => (await mapping("swap_outputs", pending.nonce)) === null, 20);
  forgetPending(pending.nonce);
  return output;
}

async function swap(label, fn, build, pendingInfo) {
  const nonce = newField();
  const factor = issueFactor();
  const pending = {nonce, factor: factor.kept, created: Date.now(), ...pendingInfo};
  writePending([...readPending(), pending]);
  try {
    await send(label, fn, build(factor.input, nonce));
  } catch (error) {
    // A rejected or abandoned swap leaves no output; keep the entry only if one exists.
    if (!(await mapping("swap_outputs", nonce).catch(() => true))) forgetPending(nonce);
    throw error;
  }
  return claim({...pending, fresh: true});
}

// A private USDCx record worth at least `amount`, picked by the wallet.
function payRecord(amount) {
  return wallet().recordInput(view.config.token.program, "Token", {amount: {gte: `${amount}u128`}});
}

async function buy() {
  const amount = toMicro($("#chain-amount").value);
  if (!amount) return fail(`Enter an amount in ${symbol()}, for example 2.5.`);
  const market = await freshMarket();
  const quote = quoteBuy(market, view.side, amount);
  if (quote === 0n) return fail("This market has no liquidity yet.");
  const minimum = withSlippage(quote);
  const usePrivate = $("#chain-pay").value === "private" && wallet().privateInputs;
  const tail = [`${market.id}u64`, `${view.side}u8`, `${amount}u64`, `${minimum}u64`];
  const output = await swap("Buy", usePrivate ? "buy" : "buy_public", (factor, nonce) => usePrivate ?
    [payRecord(amount), factor, nonce, ...tail, wallet().proofInput()] :
    [factor, nonce, ...tail], {kind: "shares", market_id: market.id, side: view.side});
  toast(`Bought ${fromMicro(output.amount)} ${sideName(rowById(market.id), output.side)} shares on ${flightLabel(market.id)}`);
}

async function addLiquidity() {
  const amount = toMicro($("#chain-amount").value);
  if (!amount) return fail(`Enter an amount in ${symbol()}, for example 25.`);
  const market = await freshMarket();
  const opening = Math.round(Number($("#chain-init").value) * 100);
  if (market.lp_supply === 0n && !(opening >= 100 && opening <= 9900)) return fail("Choose an opening chance between 1 and 99 percent.");
  if (market.lp_supply === 0n && amount < 1_000_000n) return fail(`The first deposit into a pool must be at least 1 ${symbol()}.`);
  const usePrivate = $("#chain-pay").value === "private" && wallet().privateInputs;
  const tail = [newField(), `${market.id}u64`, `${amount}u64`, `${market.lp_supply === 0n ? opening : 5000}u16`];
  await send("Add liquidity", usePrivate ? "add_liquidity" : "add_liquidity_public", usePrivate ?
    [payRecord(amount), ...tail, wallet().proofInput()] : tail);
  toast(`Added ${money(amount)} of liquidity to ${flightLabel(market.id)}`);
}

async function sell(share) {
  const market = await marketState(share.market_id);
  const quote = quoteSell(market, share.side, share.amount);
  if (quote === 0n) throw new Error("The pool cannot buy these shares right now.");
  const output = await swap("Sell", "sell", (factor, nonce) =>
    [share.input, factor, nonce, `${share.amount}u64`, `${withSlippage(quote)}u64`], {kind: "usdcx", market_id: share.market_id, side: share.side});
  toast(`Sold for ${money(output.amount, 4)}`);
}

async function redeem(share) {
  const market = await marketState(share.market_id);
  const payout = redeemValue(market.state, share.side, share.amount);
  await send("Redeem", "redeem", [share.input, `${payout}u64`]);
  toast(`Redeemed ${money(payout, 4)}`);
}

async function removeLiquidity(position) {
  await send("Remove liquidity", "remove_liquidity", [position.input, `${position.lp}u64`]);
  toast("Liquidity removed. Collect what the position is owed next.");
}

async function collect(position) {
  const market = await marketState(position.market_id);
  const plan = exitPlan(position.owed_yes, position.owed_no, market.state);
  await send("Collect", "collect", [position.input, `${plan.yesLeft}u64`, `${plan.noLeft}u64`, `${plan.pairs}u64`]);
  toast(`Collected ${money(plan.pairs, 4)}${plan.yesLeft + plan.noLeft > 0n ? " and the remaining shares" : ""}`);
}

// Runs an action, then refreshes everything it could have changed.
async function act(action) {
  if (view.busy) return;
  $("#chain-error").hidden = true;
  try {
    if (!wallet()?.address) {
      view.busy = "Connecting wallet…";
      render();
      await wallet().connect();
      view.busy = "";
      await loadHoldings();
      return render();
    }
    await action();
  } catch (error) {
    $("#chain-error").textContent = error.message || "The transaction failed.";
    $("#chain-error").hidden = false;
  } finally {
    view.busy = "";
    await loadFlights();
    // The wallet needs a moment to see new records.
    await sleep(wallet()?.address ? 2500 : 0);
    await loadHoldings();
    render();
  }
}

let toastTimer;
function toast(message) {
  const element = $("#toast");
  element.innerHTML = `${icon("check")} ${esc(message)}`;
  element.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { element.hidden = true; }, 6000);
}

// ---------------------------------------------------------------- render

const airlineMark = (code) => airlineMarks[code] ? `<span class="airline-mark ${airlineMarks[code]}">${icon(airlineMarks[code])}</span>` :
  `<span class="airline-mark chain-airline">${esc(code)}</span>`;

function delayText(flight) {
  if (flight.status === "cancelled" || flight.status === "diverted") return statusLabels[flight.status];
  const delay = flight.delay_minutes;
  const base = delay === null ? "No estimate" : delay === 0 ? "On time" : `${Math.abs(delay)}m ${delay > 0 ? "late" : "early"}`;
  return flight.status === "arrived" || flight.status === "departed" ? `${statusLabels[flight.status]} · ${base}` : base;
}

// A flight's markets in board order: delay before carousel before gate.
const marketsOf = (flight) => [...listed(flight)].sort((a, b) => a.kind - b.kind || a.param - b.param);
// One board row per flight with markets, soonest first.
function boardRows() {
  return view.flights.filter((flight) => !view.airline || flight.airline === view.airline)
    .map((flight) => ({flight, rows: marketsOf(flight)}))
    .sort((a, b) => a.flight.scheduled_time - b.flight.scheduled_time);
}

// One chip per market: the chance of YES (with the carousel for carousel markets); it opens
// the ticket on that market with YES picked.
function marketCell(flight, row) {
  if (!row) return `<span class="no-market">—</span>`;
  const id = row.market_id;
  if (row.state !== OPEN) return `<span class="closed-label">${esc(row.state === VOID ? "Void" : sideName(row, row.state === SETTLED_YES ? SIDE_YES : SIDE_NO))}</span>`;
  if (flight.result) return `<span class="closed-label">Settling</span>`;
  const market = mirrored(row);
  if (market.yes_pool === 0n || market.no_pool === 0n) return `<button class="add-liquidity" type="button" data-chain-flight="${id}" data-chain-tab="liquidity" title="Add liquidity"><span class="wide-only">Add l</span><span class="narrow-only">L</span>iquidity</button>`;
  const {kind, param} = marketKind(row);
  const label = (kind === MARKET_CAROUSEL ? `C${carouselName(param)} · ` : "") + percent(sidePrice(market, SIDE_YES));
  return `<button class="price-chip over${id === view.selected ? " current" : ""}" type="button" data-chain-flight="${id}" data-chain-side="${SIDE_YES}" title="${esc(marketQuestion(row))}">${esc(label)}</button>`;
}

let boardMarkup, headMarkup;
function renderBoard() {
  const status = {
    connecting: "Connecting to the publisher…",
    offline: "The publisher is not reachable. Start it with `cargo run -- serve` in publisher/.",
    ready: view.config ? `Aleo ${view.config.network} · ${view.config.market_program_id} · paid in ${symbol()} · delay, baggage carousel and gate-change markets` : "",
  }[view.status];
  const feed = $("#chain-feed-status");
  feed.textContent = view.status === "ready" ? "" : status;
  feed.hidden = view.status === "ready";
  if (view.config) $("#site-footer").textContent = `Runway · Flight markets on Aleo ${view.config.network} · ${view.config.market_program_id} · paid in ${symbol()}`;
  // One column per kind of question on this side of the board.
  const rows = boardRows();
  const kinds = [...new Set(view.flights.flatMap(listed).map((row) => marketKind(row).kind))].sort();
  const columnName = {[MARKET_DELAY]: "Late 30+", [MARKET_CAROUSEL]: "Carousel", [MARKET_GATE]: "Gate change"};
  const head = `<tr><th scope="col">Flight</th><th scope="col">${view.kind === "D" ? "To" : "From"}</th><th scope="col">Status</th>${kinds.map((kind) => `<th scope="col" class="market-col">${columnName[kind] ?? "Market"}</th>`).join("")}</tr>`;
  if (head !== headMarkup) {
    $("#chain-board-head").innerHTML = head;
    headMarkup = head;
  }
  const markup = rows.map(({flight, rows}) => {
    const selected = rows.some((row) => row.market_id === view.selected);
    const when = flight.actual_time ?? flight.scheduled_time;
    return `<tr data-chain-row="${esc(flight.flight_key)}" class="${selected ? "selected" : ""}">
      <td><button class="flight-name" type="button" aria-pressed="${selected}" title="${esc(airlineNames[flight.airline] ?? flight.airline)}">${airlineMark(flight.airline)}<b>${esc(flight.airline)} ${esc(flight.flight_number)}</b></button></td>
      <td><span class="route-text">${esc(flight.city || flight.route)}</span></td>
      <td><span class="status-line"><span class="board-time">${localTime.format(when * 1000)}</span><span class="delay-pip ${flight.delay_minutes !== null && flight.delay_minutes <= 5 ? "good" : ""}">${esc(delayText(flight))}</span></span></td>
      ${kinds.map((kind) => `<td class="market-col">${marketCell(flight, rows.find((row) => marketKind(row).kind === kind))}</td>`).join("")}</tr>`;
  }).join("") || `<tr><td colspan="${3 + Math.max(kinds.length, 1)}" class="no-flights">${view.status !== "ready" ? esc(status) : view.airline ?
    `No ${esc(airlineNames[view.airline] ?? view.airline)} markets for this flight direction.` : "No on-chain markets for this flight direction."}</td></tr>`;
  if (markup !== boardMarkup) {
    $("#chain-board").innerHTML = markup;
    boardMarkup = markup;
  }
  for (const button of document.querySelectorAll("[data-chain-kind]")) button.setAttribute("aria-pressed", String(button.dataset.chainKind === view.kind));
  renderAirlines();
}

// One chip per airline with flights on the board, with their count (and the chosen airline,
// even with none now).
let airlineMarkup;
function renderAirlines() {
  const counts = new Map();
  for (const flight of view.flights) counts.set(flight.airline, (counts.get(flight.airline) ?? 0) + 1);
  if (view.airline && !counts.has(view.airline)) counts.set(view.airline, 0);
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  const airlines = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const chip = (code, label, count, extra = "") => `<button type="button" class="${extra}" data-chain-airline="${esc(code)}" aria-pressed="${(view.airline ?? "") === code}" title="${esc(label)}">${extra ? "" : airlineMark(code)}${esc(extra ? label : code)} <small>${count}</small></button>`;
  const markup = counts.size < 2 && !view.airline ? "" :
    chip("", "All", total, "all") + airlines.map(([code, count]) => chip(code, airlineNames[code] ?? code, count)).join("");
  if (markup !== airlineMarkup) {
    $("#chain-airlines").innerHTML = markup;
    airlineMarkup = markup;
  }
}

// One card per market of the selected flight: its question and the price of each side. The
// selected card's prices come fresh from the chain, the others from the publisher's mirror.
let cardsMarkup;
function renderCards(flight, liquidity) {
  const markup = marketsOf(flight).map((row) => {
    const selected = row.market_id === view.selected;
    const market = selected && view.market?.id === row.market_id ? view.market : mirrored(row);
    const side = names(row);
    const question = marketQuestion(row) + (marketKind(row).kind === MARKET_GATE && flight.baseline_gate ? ` (listed at gate ${flight.baseline_gate}, now ${flight.gate || "none"})` : "");
    const empty = market.yes_pool === 0n || market.no_pool === 0n;
    const note = market.state !== OPEN ? stateLabel(row, market.state) : flight.result ? "Settling…" : empty ? "Needs liquidity" : "";
    const button = (value, label, kind) => `<button class="side ${kind}" type="button" data-card-side="${value}" aria-pressed="${selected && !liquidity && view.side === value}">` +
      `<span>${esc(label)}</span><strong>${note ? "—" : percent(sidePrice(market, value))}</strong></button>`;
    return `<div class="market-card${selected ? " selected" : ""}" data-card-market="${row.market_id}" ${selected ? 'aria-current="true"' : ""}>` +
      `<div class="market-card-head"><b>${esc(question)}</b>${note ? `<small>${esc(note)}</small>` : ""}</div>` +
      `<div class="sides">${button(SIDE_YES, side.yes, "over")}${button(SIDE_NO, side.no, "under")}</div></div>`;
  }).join("");
  const cards = $("#chain-cards");
  if (markup !== cardsMarkup) {
    cards.innerHTML = markup;
    cardsMarkup = markup;
  }
  cards.classList.toggle("picking", liquidity);
}

function renderTicket() {
  const flight = selectedFlight(), row = selectedRow(), connected = Boolean(wallet()?.address);
  const side = names(row);
  const market = view.market?.id === row?.market_id ? view.market : null;
  $("#chain-ticket-flight").innerHTML = flight ?
    `${airlineMark(flight.airline)}<div class="flight-info"><b>${esc(flight.airline)} ${esc(flight.flight_number)}</b><small>${esc(flight.route)}</small></div><span class="flight-status"><i></i>${esc(statusLabels[flight.status] ?? flight.status)}</span>` :
    '<div class="flight-info"><b>No flight selected</b><small>Pick a flight on the board.</small></div>';
  const open = market && market.state === OPEN && !flight?.result;
  const empty = !market || market.yes_pool === 0n || market.no_pool === 0n;
  const liquidity = view.tab === "liquidity";
  const status = $("#chain-market-status");
  status.textContent = flight && !market ? "Loading market prices…" : "";
  status.hidden = !status.textContent;
  $("#chain-unit").textContent = symbol();
  $("label[for=chain-init]").textContent = `Opening chance of ${side.yes} (%)`;
  for (const button of document.querySelectorAll("#chain-tabs [data-chain-tab]")) button.setAttribute("aria-pressed", String(button.dataset.chainTab === view.tab));
  renderCards(flight, liquidity);
  $("#chain-init-field").hidden = !liquidity || !market || market.lp_supply !== 0n;
  const privateOption = $("#chain-pay option[value=private]");
  privateOption.disabled = connected && !wallet().privateInputs;
  if (privateOption.disabled) $("#chain-pay").value = "public";

  const amount = toMicro($("#chain-amount").value);
  const quote = !liquidity && open && !empty && amount ? quoteBuy(market, view.side, amount) : 0n;
  $("#chain-receive-label").textContent = liquidity ? "Pool share" : "You receive";
  $("#chain-receive").textContent = liquidity ?
    (amount && market ? (market.lp_supply === 0n ? "100%" : percent(Number(amount * 10_000n / ((market.yes_pool > market.no_pool ? market.yes_pool : market.no_pool) + amount)) / 10_000)) : "—") :
    quote ? `${fromMicro(quote)} shares` : "—";
  $("#chain-payout-row").hidden = liquidity;
  $("#chain-payout").textContent = quote ? money(quote) : "—";

  const submit = $("#chain-submit");
  submit.disabled = Boolean(view.busy) || (connected && (!open || (!liquidity && empty)));
  submit.innerHTML = view.busy ? esc(view.busy) : !connected ? "Connect wallet" : !market ? "No market yet" : !open ? "Market closed" :
    liquidity ? `Add liquidity ${icon("arrow")}` : empty ? "Needs liquidity" : `Buy ${esc(sideName(row, view.side))} ${icon("arrow")}`;
  $("#chain-progress").textContent = view.busy ? "Keep this tab open. A trade needs two approvals: the swap, then the claim." : "";
}

function positionRow(title, detail, cells, action) {
  return `<article class="position-list-row"><div class="position-identity"><strong>${esc(title)}</strong><small>${esc(detail)}</small></div>
    <dl class="position-mark">${cells.map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join("")}</dl>${action}</article>`;
}
const actionButton = (label, attribute, index) => `<button class="close-position" type="button" ${attribute}="${index}" ${view.busy ? "disabled" : ""}>${label}</button>`;

function renderPositions() {
  const pending = readPending();
  const rows = [];
  pending.forEach((item, index) => rows.push(positionRow(flightLabel(item.market_id),
    `${item.kind === "shares" ? "Bought" : "Sold"} ${sideName(rowById(item.market_id), item.side)} · waiting for its claim`,
    [["Step", "2 of 2"], ["Started", new Date(item.created).toLocaleTimeString()]], actionButton("Claim", "data-chain-claim", index))));
  view.shares.forEach((share, index) => {
    const row = view.allFlights.flatMap((flight) => flight.markets).find((market) => market.market_id === share.market_id);
    const state = row?.state ?? OPEN;
    const value = state === OPEN ? (row ? quoteSell(mirrored(row), share.side, share.amount) : null) : redeemValue(state, share.side, share.amount);
    const action = state === OPEN ? actionButton("Sell", "data-chain-sell", index) :
      value > 0n ? actionButton("Redeem", "data-chain-redeem", index) : '<span class="position-paused">Lost</span>';
    rows.push(positionRow(flightLabel(share.market_id), `${sideName(row, share.side)} · ${state === OPEN ? "open" : stateLabel(row, state)}`,
      [["Shares", fromMicro(share.amount)], ["Pays if right", money(share.amount)], [state === OPEN ? "Sell value" : "Worth", value === null ? "—" : money(value, 4)]], action));
  });
  view.positions.forEach((position, index) => {
    const owed = position.owed_yes + position.owed_no > 0n;
    const action = position.lp > 0n ? actionButton("Remove", "data-chain-remove", index) : actionButton("Collect", "data-chain-collect", index);
    const row = rowById(position.market_id);
    rows.push(positionRow(flightLabel(position.market_id), `Liquidity${owed && position.lp > 0n ? " · has shares to collect after removal" : ""}`,
      [["In pool", fromMicro(position.lp)], [`Owed ${sideName(row, SIDE_YES)}`, fromMicro(position.owed_yes)], [`Owed ${sideName(row, SIDE_NO)}`, fromMicro(position.owed_no)]], action));
  });
  // Only shown when there is something to show: positions, or why they could not be read.
  $("#chain-positions").hidden = !rows.length && !view.note;
  $("#chain-position-count").textContent = rows.length;
  $("#chain-position-list").innerHTML = rows.join("");
  $("#chain-position-note").textContent = view.note;
  $("#chain-position-note").hidden = !view.note;
}

function renderWallet() {
  const address = wallet()?.address;
  $("#chain-wallet-label").textContent = address ? `${address.slice(0, 9)}…${address.slice(-4)}` : "Connect wallet";
  $("#chain-wallet").title = address ? `${wallet().walletName} · click to disconnect` : "Connect Shield or Leo Wallet";
}

function render() {
  renderWallet();
  renderBoard();
  renderTicket();
  renderPositions();
}

// ---------------------------------------------------------------- events

const narrowLayout = matchMedia("(max-width: 740px)");
const ticketDialog = $("#mobile-ticket-dialog");
const ticket = $("#chain-ticket");
const ticketHome = ticket.parentElement;

function placeTicket() {
  if (narrowLayout.matches) {
    ticketDialog.append(ticket);
  } else {
    if (ticketDialog.open) ticketDialog.close();
    ticketHome.prepend(ticket);
  }
}

function revealTicket(moveFocus = false) {
  if (narrowLayout.matches && !ticketDialog.open) ticketDialog.showModal();
  if (moveFocus) $("#chain-ticket-title").focus({preventScroll:true});
}

narrowLayout.addEventListener("change", placeTicket);
placeTicket();
$("#mobile-ticket-open").addEventListener("click", () => revealTicket(true));
$("#mobile-ticket-close").addEventListener("click", () => ticketDialog.close());

for (const button of document.querySelectorAll("[data-chain-kind]")) button.addEventListener("click", () => {
  view.kind = button.dataset.chainKind;
  view.selected = null;
  loadFlights();
});
$("#chain-airlines").addEventListener("click", (event) => {
  const button = event.target.closest("[data-chain-airline]");
  if (!button) return;
  view.airline = button.dataset.chainAirline || null;
  try {
    if (view.airline) localStorage.setItem("runway-airline", view.airline);
    else localStorage.removeItem("runway-airline");
  } catch {}
  render();
});
$("#chain-board").addEventListener("click", (event) => {
  const row = event.target.closest("[data-chain-row]");
  if (!row) return;
  // A price chip picks its market and side; elsewhere on the row keeps the market already
  // selected in this flight, or takes its first one (the delay market).
  const pick = event.target.closest("[data-chain-flight]");
  const rows = marketsOf(view.flights.find((flight) => flight.flight_key === row.dataset.chainRow));
  if (pick) view.selected = Number(pick.dataset.chainFlight);
  else if (!rows.some((market) => market.market_id === view.selected)) view.selected = rows[0]?.market_id ?? null;
  const flight = selectedFlight();
  if (flight) window.dispatchEvent(new CustomEvent("runway-focus-flight", {detail: {kind: view.kind, flight_key: flight.flight_key,
    airline: flight.airline, number: flight.flight_number, city: flight.city}}));
  view.tab = pick?.dataset.chainTab ?? "buy";
  if (pick?.dataset.chainSide) view.side = Number(pick.dataset.chainSide);
  render();
  revealTicket(event.detail === 0);
  loadMarket().then(render);
});
for (const button of document.querySelectorAll("#chain-tabs [data-chain-tab]")) button.addEventListener("click", () => { view.tab = button.dataset.chainTab; render(); });
// A side in a question card picks that market and side; on the liquidity tab, the card itself.
$("#chain-cards").addEventListener("click", (event) => {
  const card = event.target.closest("[data-card-market]");
  if (!card) return;
  const id = Number(card.dataset.cardMarket);
  const side = event.target.closest("[data-card-side]")?.dataset.cardSide;
  if (side && view.tab !== "liquidity") view.side = Number(side);
  else if (!side && view.tab !== "liquidity") return;
  const changed = id !== view.selected;
  view.selected = id;
  render();
  if (changed) loadMarket().then(render);
});
$("#chain-amount").addEventListener("input", renderTicket);
$("#chain-form").addEventListener("submit", (event) => {
  event.preventDefault();
  act(view.tab === "liquidity" ? addLiquidity : buy);
});
$("#chain-position-list").addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  const data = button.dataset;
  if (data.chainClaim) return act(() => claim(readPending()[Number(data.chainClaim)]).then(() => toast("Claimed.")));
  if (data.chainSell) return act(() => sell(view.shares[Number(data.chainSell)]));
  if (data.chainRedeem) return act(() => redeem(view.shares[Number(data.chainRedeem)]));
  if (data.chainRemove) return act(() => removeLiquidity(view.positions[Number(data.chainRemove)]));
  if (data.chainCollect) return act(() => collect(view.positions[Number(data.chainCollect)]));
});
$("#chain-refresh").addEventListener("click", () => loadFlights().then(loadHoldings).then(render));
$("#chain-wallet").addEventListener("click", () => {
  if (wallet()?.address) wallet().disconnect();
  else act(async () => {});
});
window.addEventListener("runway-wallet", () => loadHoldings().then(render));
// A plane picked on the radar: open its market in the ticket.
window.addEventListener("runway-select-flight", async ({detail}) => {
  const delayMarket = () => listed(view.flights.find((flight) => flight.flight_key === detail.flight_key))
    .find((row) => marketKind(row).kind === MARKET_DELAY)?.market_id ?? null;
  if (detail.kind !== view.kind) {
    view.kind = detail.kind;
    await loadFlights();
  }
  view.selected = delayMarket() ?? view.selected;
  view.tab = "buy";
  render();
  loadMarket().then(render);
});

loadFlights().then(loadHoldings).then(render);
setInterval(loadFlights, 15000);
// Records can reach the wallet a little after a transaction; look again now and then, so a
// new position shows up without a refresh.
setInterval(() => { if (wallet()?.address && !view.busy) loadHoldings().then(renderPositions); }, 30000);
