// Market maker for the flight markets. It registers upcoming MSY flights through the
// publisher and opens and seeds markets on them in the market program (flight_markets_usdcx.aleo,
// paid in testnet USDCx from the maker's public balance): late by THRESHOLD minutes
// (arrivals), bags on the expected carousel (arrivals) and a gate change before departure
// (departures). Once a market is settled (the publisher does that), it takes the liquidity
// out again, back to its public balance.
//
// Positions it opened in flight_markets.aleo before the markets moved to USDCx (paid in
// credits) are still closed the old way; it settles those markets itself, as the publisher
// now only settles the market program's.
//
//   MAKER_PRIVATE_KEY=APrivateKey1... node maker/market-maker.mjs          # loop
//   MAKER_PRIVATE_KEY=APrivateKey1... node maker/market-maker.mjs --once   # one pass
//
// Transactions go through `leo execute`, like the publisher's. A transaction counts as
// done once the mapping it writes shows the change, because `leo execute` also exits 0
// for a transaction that is rejected on-chain.

import {execFile} from "node:child_process";
import {randomBytes} from "node:crypto";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {promisify} from "node:util";
import {MARKET_CAROUSEL, MARKET_DELAY, MARKET_GATE, OPEN, carouselCode, carouselName, exitPlan, member, randomField as fieldFrom} from "../runway-chain-math.mjs";

export {OPEN, SETTLED_NO, SETTLED_YES, VOID, exitPlan, member} from "../runway-chain-math.mjs";

const run = promisify(execFile);
const MICRO = 1_000_000; // base units per token: microcredits, or USDCx's 6 decimals
// Where the maker's markets lived before they moved to USDCx; its positions there have no `program`.
const LEGACY_PROGRAM = "flight_markets.aleo";
const FINAL_STATUSES = new Set(["arrived", "departed", "cancelled", "diverted"]);

export function readConfig(env = process.env) {
  const number = (name, fallback) => {
    const value = Number(env[name] ?? fallback);
    if (!Number.isFinite(value)) throw new Error(`${name} must be a number`);
    return value;
  };
  return {
    publisher: (env.PUBLISHER_URL ?? "http://127.0.0.1:4180").replace(/\/$/, ""),
    privateKey: env.MAKER_PRIVATE_KEY ?? "",
    leo: env.LEO_BIN ?? "leo",
    airlines: new Set((env.MAKER_AIRLINES ?? "DL,UA,AA,WN,MX").split(",").map((code) => code.trim().toUpperCase()).filter(Boolean)),
    kind: env.MAKER_KIND === "D" ? "D" : "A",
    threshold: number("MAKER_THRESHOLD_MIN", 30),
    // Which markets to open: delay (late by MAKER_THRESHOLD_MIN, on MAKER_KIND flights),
    // carousel (arrivals) and gate (departures).
    markets: new Set((env.MAKER_MARKETS ?? "delay,carousel,gate").split(",").map((name) => name.trim().toLowerCase()).filter(Boolean)),
    // Per market, in the market program's token (USDCx).
    liquidity: Math.round(number("MAKER_LIQUIDITY", 5) * MICRO),
    maxOpen: number("MAKER_MAX_OPEN", 8),
    pollMs: number("MAKER_POLL_SECS", 60) * 1000,
    stateFile: env.MAKER_STATE ?? fileURLToPath(new URL("../.maker-state.json", import.meta.url)),
    // Legacy credits positions: move what they pay out back to the public balance.
    unshield: env.MAKER_UNSHIELD !== "false",
  };
}

// Opening probability of YES in basis points. A flight with no estimate opens at 15%; a
// flight already estimated a full threshold late opens at 75%. Trades move it from there.
export function initialYesBps(delayMinutes, thresholdMinutes) {
  if (delayMinutes == null) return 1500;
  const probability = 0.15 + 0.6 * (delayMinutes / thresholdMinutes);
  return Math.round(Math.min(0.9, Math.max(0.05, probability)) * 10000);
}

// The carousel an arrival's bags will most likely come out on: the feed's, once it shows one,
// else the one the airline's other flights use most today. 0 if there is no clue.
export function expectedCarousel(flight, flights) {
  const shown = carouselCode(flight.bags);
  if (shown) return {carousel: shown, shown: true};
  const counts = new Map();
  for (const other of flights) {
    const code = other.kind === 1 && other.airline === flight.airline ? carouselCode(other.bags) : 0;
    if (code) counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  const [carousel] = [...counts].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0] ?? [0];
  return {carousel, shown: false};
}

export const marketKey = (flightKey, kind, param) => `${flightKey}:${kind}:${param}`;

// The markets worth opening next, soonest flight first: each with its kind, parameter and
// opening YES price. Flights the maker already holds that market on, or that already have it,
// are skipped.
export function eligibleMarkets(flights, {airlines, threshold, kind = "A", markets = new Set(["delay"]), minLeadMin, known, now = Date.now() / 1000}) {
  const picks = [];
  const upcoming = flights.filter((flight) => airlines.has(flight.airline) && !FINAL_STATUSES.has(flight.status) &&
    flight.scheduled_time - now >= (minLeadMin + 5) * 60 && !["failed", "gave_up"].includes(flight.reg_status));
  for (const flight of upcoming) {
    const has = (k, p) => known.has(marketKey(flight.flight_key, k, p)) ||
      flight.markets.some((market) => Number(market.kind ?? MARKET_DELAY) === k && Number(market.param ?? market.threshold_minutes) === p);
    const add = (k, p, bps, label) => { if (!has(k, p)) picks.push({flight, kind: k, param: p, bps, label}); };
    if (markets.has("delay") && flight.kind === (kind === "D" ? 2 : 1)) {
      add(MARKET_DELAY, threshold, initialYesBps(flight.delay_minutes, threshold), `late by ${threshold}+`);
    }
    if (markets.has("carousel") && flight.kind === 1) {
      const {carousel, shown} = expectedCarousel(flight, flights);
      // Shown carousels rarely move; a guess from the airline's habits is weaker.
      if (carousel) add(MARKET_CAROUSEL, carousel, shown ? 8500 : 6000, `carousel ${carouselName(carousel)}`);
    }
    if (markets.has("gate") && flight.kind === 2 && String(flight.gate ?? "").trim()) {
      add(MARKET_GATE, 0, 1000, "gate change");
    }
  }
  return picks.sort((a, b) => a.flight.scheduled_time - b.flight.scheduled_time);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const randomField = () => fieldFrom(randomBytes(30));
const log = (...parts) => console.log(new Date().toISOString(), ...parts);

export class Maker {
  constructor(config) {
    this.config = config;
    this.state = {address: null, positions: []};
  }

  async load() {
    try { this.state = JSON.parse(await readFile(this.config.stateFile, "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    this.chain = await this.api("/api/config");
    // The feed (flights, results, details) and the program the markets live in.
    this.feed = this.chain.program_id;
    this.markets = this.chain.market_program_id ?? this.chain.program_id;
    this.token = this.chain.token ?? {program: "credits.aleo", symbol: "credits"};
  }

  // The program a position's market lives in.
  programOf(position) { return position.program ?? LEGACY_PROGRAM; }

  save() { return writeFile(this.config.stateFile, JSON.stringify(this.state, null, 2)); }

  async api(path, options) {
    const response = await fetch(this.config.publisher + path, {signal: AbortSignal.timeout(20000), ...options});
    const body = await response.json().catch(() => null);
    if (!response.ok) throw new Error(`${path}: ${response.status} ${body?.error ?? ""}`);
    return body;
  }

  // A mapping value as plaintext, or null when the key is absent.
  async mapping(name, key, program = this.markets) {
    const url = `${this.chain.endpoint.replace(/\/$/, "")}/${this.chain.network}/program/${program}/mapping/${name}/${key}`;
    const response = await fetch(url, {signal: AbortSignal.timeout(20000)});
    if (!response.ok) throw new Error(`${name}[${key}]: ${response.status}`);
    return response.json();
  }

  async height() {
    const url = `${this.chain.endpoint.replace(/\/$/, "")}/${this.chain.network}/block/height/latest`;
    return Number(await fetch(url, {signal: AbortSignal.timeout(20000)}).then((response) => response.json()));
  }

  // Runs `leo execute`; resolves with its JSON result (`outputs` holds record plaintexts).
  async execute(fn, args, program = this.markets) {
    const dir = await mkdtemp(join(tmpdir(), "maker-leo-"));
    const out = join(dir, "execute.json");
    const argv = ["execute", `${program}::${fn}`, ...args, "--broadcast", "-y", "--network", this.chain.network,
      "--endpoint", this.chain.endpoint, `--json-output=${out}`, ...(this.chain.devnet ? ["--devnet"] : [])];
    try {
      // The key goes through the environment, never argv.
      await run(this.config.leo, argv, {cwd: dir, env: {...process.env, PRIVATE_KEY: this.config.privateKey}, timeout: 600000, maxBuffer: 1 << 26});
      const result = JSON.parse(await readFile(out, "utf8"));
      if (!this.state.address && result.config?.address) this.state.address = result.config.address;
      log("tx", fn, result.transaction_id);
      return result;
    } catch (error) {
      throw new Error(`leo execute ${fn} failed: ${String(error.stderr ?? error.message).replace(/\x1b\[[0-9;]*m/g, "").slice(-600)}`);
    } finally {
      await rm(dir, {recursive: true, force: true});
    }
  }

  async until(what, check, tries = 40) {
    for (let attempt = 0; attempt < tries; attempt++) {
      const value = await check().catch(() => null);
      if (value) return value;
      await sleep(3000);
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  async findMarket(flightKey, kind, param) {
    const count = Number(String(await this.mapping("market_count", "0u8") ?? "0").replace(/u64$/, ""));
    for (let id = count - 1; id >= 0; id--) {
      const market = await this.mapping("markets", `${id}u64`);
      if (!market || member(market, "flight_key") !== flightKey) continue;
      const threshold = Number(member(market, "threshold_minutes"));
      if (kind === MARKET_DELAY ? threshold === param : threshold === 0 && await this.isType(id, kind, param)) return id;
    }
    return null;
  }

  async isType(id, kind, param) {
    const type = await this.mapping("market_types", `${id}u64`);
    return Boolean(type) && Number(member(type, "kind")) === kind && Number(member(type, "param")) === param;
  }

  async open({flight, kind, param, bps, label}) {
    log("open", flight.canonical_id, label);
    const registered = await this.api("/flights/register", {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({canonical_id: flight.canonical_id})});
    if (registered.reg_status !== "confirmed") {
      await this.until(`registration of ${flight.canonical_id}`, async () => (await this.api(`/api/flights/${flight.flight_key}`)).reg_status === "confirmed");
    }
    // A gate-change market needs the gate the publisher signed at registration.
    if (kind === MARKET_GATE) await this.until(`the baseline gate of ${flight.canonical_id}`, () => this.mapping("baselines", `${flight.flight_key}field`, this.feed));
    let marketId = await this.findMarket(flight.flight_key, kind, param);
    if (marketId === null) {
      if (kind === MARKET_DELAY) await this.execute("create_market", [`${flight.flight_key}field`, `${param}u32`]);
      else await this.execute("create_typed_market", [`${flight.flight_key}field`, `${kind}u8`, `${param}u32`]);
      marketId = await this.until("the market", async () => { const id = await this.findMarket(flight.flight_key, kind, param); return id === null ? null : {id}; }).then((found) => found.id);
    }
    const seed = randomField();
    const added = await this.execute("add_liquidity_public", [seed, `${marketId}u64`, `${this.config.liquidity}u64`, `${bps}u16`]);
    const nft = added.outputs[0];
    const position = {
      program: this.markets, canonical_id: flight.canonical_id, flight_key: flight.flight_key, deadline_height: flight.deadline_height, kind, param,
      market_id: marketId, position_id: member(nft, "position_id"), nft, status: "open", opened_at: Date.now(), init_yes_bps: bps,
    };
    this.state.positions.push(position);
    await this.save();
    await this.until("the position", () => this.mapping("positions", `${position.position_id}field`));
    log("seeded", flight.canonical_id, label, `market ${marketId}`, `${this.config.liquidity / MICRO} ${this.token.symbol} at ${bps / 100}% YES`);
  }

  // The maker's public balance of the market token, in base units; null if unknown.
  async balance() {
    if (!this.state.address) return null;
    const plaintext = this.token.program === "credits.aleo"
      ? await this.mapping("account", this.state.address, "credits.aleo")
      : await this.mapping("balances", this.state.address, this.token.program);
    return BigInt(String(plaintext ?? "0").replace(/u(64|128)$/, ""));
  }

  // Moves a private credits record back to the maker's public balance so it can be reused.
  async unshield(record) {
    const amount = member(record, "microcredits");
    if (!this.config.unshield || amount === "0" || !this.state.address) return;
    await this.execute("transfer_private_to_public", [record, this.state.address, `${amount}u64`], "credits.aleo");
  }

  async close(position) {
    const program = this.programOf(position);
    const legacy = program === LEGACY_PROGRAM && program !== this.markets;
    // A legacy market reads its own feed; the others read the publisher's feed program.
    const feed = legacy ? program : this.feed;
    const marketState = async () => Number(member(await this.mapping("markets", `${position.market_id}u64`, program), "state"));
    let state = await marketState();
    if (state === OPEN) {
      const fk = `${position.flight_key}field`;
      if (await this.mapping("results", fk, feed)) {
        // The publisher settles markets of the market program shortly after the result.
        // Legacy ones are left to the maker; carousel and gate markets also need the final details.
        if (!legacy || ((position.kind ?? MARKET_DELAY) !== MARKET_DELAY && !await this.mapping("details", fk, feed))) return false;
        await this.execute("settle_market", [`${position.market_id}u64`], program);
      } else {
        // Without a result the market can only be voided, and only after the flight's deadline.
        if (!position.deadline_height || await this.height() < position.deadline_height) return false;
        await this.execute("void_market", [`${position.market_id}u64`], program);
      }
      state = await this.until("the settlement", async () => { const s = await marketState(); return s === OPEN ? null : {s}; }).then((found) => found.s);
    }
    const key = `${position.position_id}field`;
    let onChain = await this.mapping("positions", key, program);
    const lp = BigInt(member(onChain, "lp"));
    if (lp > 0n) {
      position.nft = (await this.execute("remove_liquidity", [position.nft, `${lp}u64`], program)).outputs[0];
      await this.save();
      onChain = await this.until("the removal", async () => { const p = await this.mapping("positions", key, program); return member(p, "lp") === "0" ? p : null; });
    }
    const plan = exitPlan(BigInt(member(onChain, "owed_yes")), BigInt(member(onChain, "owed_no")), state);
    if (plan.pairs + plan.yesLeft + plan.noLeft > 0n) {
      const args = [position.nft, `${plan.yesLeft}u64`, `${plan.noLeft}u64`, `${plan.pairs}u64`];
      // Legacy markets pay private credits records; the USDCx markets pay the maker's public balance.
      const collected = await this.execute(legacy ? "collect" : "collect_public", args, program);
      position.nft = collected.outputs[0];
      position.returned = String(plan.pairs + plan.redeemYes + plan.redeemNo);
      await this.save();
      await this.until("the collection", async () => { const p = await this.mapping("positions", key, program); return member(p, "owed_yes") === "0" && member(p, "owed_no") === "0"; });
      if (legacy) await this.unshield(collected.outputs[3]);
      for (const [index, payout] of [[1, plan.redeemYes], [2, plan.redeemNo]]) {
        if (payout <= 0n) continue;
        if (legacy) await this.unshield((await this.execute("redeem", [collected.outputs[index], `${payout}u64`], program)).outputs[0]);
        else await this.execute("redeem_public", [collected.outputs[index], `${payout}u64`], program);
      }
    }
    position.status = "closed";
    position.outcome = state;
    await this.save();
    const unit = legacy ? "credits" : this.token.symbol;
    log("closed", position.canonical_id, `${program} market ${position.market_id}`, `returned ${Number(position.returned ?? 0) / MICRO} ${unit}`);
    return true;
  }

  async pass() {
    for (const position of this.state.positions.filter((item) => item.status === "open")) {
      try { await this.close(position); } catch (error) { log("close failed", position.canonical_id, error.message); }
    }
    // Slots count positions in the market program only: legacy ones tie up no USDCx.
    const open = this.state.positions.filter((item) => item.status === "open" && this.programOf(item) === this.markets).length;
    if (open >= this.config.maxOpen) return;
    const balance = await this.balance().catch(() => null);
    if (balance !== null && balance < BigInt(this.config.liquidity)) {
      log("waiting for funds:", `${Number(balance) / MICRO} ${this.token.symbol} public, ${this.config.liquidity / MICRO} needed per market`);
      return;
    }
    const flights = await this.api("/api/flights");
    const candidates = eligibleMarkets(flights, {
      airlines: this.config.airlines, threshold: this.config.threshold, kind: this.config.kind, markets: this.config.markets,
      minLeadMin: this.chain.min_lead_min ?? 45,
      // Positions from before market types are delay markets.
      known: new Set(this.state.positions.filter((item) => this.programOf(item) === this.markets)
        .map((item) => marketKey(item.flight_key, item.kind ?? MARKET_DELAY, item.param ?? this.config.threshold))),
    });
    let funds = balance;
    for (const pick of candidates.slice(0, this.config.maxOpen - open)) {
      if (funds !== null && funds < BigInt(this.config.liquidity)) break;
      try { await this.open(pick); } catch (error) { log("open failed", pick.flight.canonical_id, pick.label, error.message); }
      funds = await this.balance().catch(() => null);
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const config = readConfig();
  if (!config.privateKey) {
    console.error("Set MAKER_PRIVATE_KEY to an account with public USDCx (liquidity) and credits (fees).");
    process.exit(1);
  }
  const maker = new Maker(config);
  await maker.load();
  log("maker for", maker.markets, `(${maker.token.symbol}, feed ${maker.feed})`, "on", maker.chain.network, "via", config.publisher);
  for (;;) {
    try { await maker.pass(); } catch (error) { log("pass failed", error.message); }
    if (process.argv.includes("--once")) break;
    await sleep(config.pollMs);
  }
}
