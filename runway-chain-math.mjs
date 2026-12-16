// Pure helpers for flight_markets.aleo, shared by the browser UI and the market maker.
// The pricing functions mirror `buy_out` and `sell_gross` in contracts/flight_markets,
// so a quote computed here is exactly what the contract pays for the same reserves.

export const MICRO = 1_000_000n;          // microcredits per credit; one share pays one microcredit
export const FEE_BPS = 200n;
export const BPS = 10_000n;
export const SIDE_YES = 1, SIDE_NO = 2;
export const OPEN = 0, SETTLED_YES = 1, SETTLED_NO = 2, VOID = 3;
export const OUT_SHARES = 1, OUT_CREDITS = 2;

// Market kinds (`MarketType.kind` on-chain): late by `param` minutes, bags on carousel
// `param`, gate change before departure.
export const MARKET_DELAY = 1, MARKET_CAROUSEL = 2, MARKET_GATE = 3;

// Baggage carousel as the contract counts it: "1".."9" as is, "INT" is 10, anything else 0.
export function carouselCode(bags) {
  const text = String(bags ?? "").trim();
  if (/^[1-9]$/.test(text)) return Number(text);
  return text.toUpperCase() === "INT" ? 10 : 0;
}

export function carouselName(code) {
  return Number(code) === 10 ? "INT" : String(code);
}

// What a mirrored market asks. Markets from before market types read as delay markets.
export function marketKind(market) {
  return {kind: Number(market.kind ?? MARKET_DELAY), param: Number(market.param ?? market.threshold_minutes)};
}

export function marketQuestion(market) {
  const {kind, param} = marketKind(market);
  if (kind === MARKET_CAROUSEL) return `Bags on carousel ${carouselName(param)}`;
  if (kind === MARKET_GATE) return "Gate change before departure";
  return `Late by ${param}+ min`;
}

// Names for the YES and NO side of a market.
export function sideNames(market) {
  const {kind, param} = marketKind(market);
  if (kind === MARKET_CAROUSEL) return {yes: `Carousel ${carouselName(param)}`, no: "Other carousel"};
  if (kind === MARKET_GATE) return {yes: "Gate changes", no: "Same gate"};
  return {yes: "Late", no: "Not late"};
}

export function isqrt(value) {
  if (value < 2n) return value;
  let low = 1n, high = 1n << BigInt(value.toString(2).length / 2 + 1 | 0);
  while (low < high) {
    const middle = (low + high + 1n) >> 1n;
    if (middle * middle <= value) low = middle; else high = middle - 1n;
  }
  return low;
}

// Shares received for `amountIn` microcredits; `reserveBought` is the pool's reserve of that side.
export function buyOut(reserveBought, reserveOther, amountIn) {
  const net = amountIn - amountIn * FEE_BPS / BPS;
  const denominator = reserveOther + net;
  if (denominator === 0n) return 0n;
  return reserveBought + net - (reserveBought * reserveOther + denominator - 1n) / denominator;
}

// Microcredits received, after the fee, for selling `sharesIn` into the reserve `reserveSold`.
export function sellNet(reserveSold, reserveOther, sharesIn) {
  const total = reserveSold + sharesIn + reserveOther;
  const discriminant = total * total - 4n * sharesIn * reserveOther;
  const root = isqrt(discriminant);
  const gross = (total - (root * root === discriminant ? root : root + 1n)) / 2n;
  return gross - gross * FEE_BPS / BPS;
}

// [reserve of `side`, reserve of the other side]
export function reserves(market, side) {
  return side === SIDE_YES ? [market.yes_pool, market.no_pool] : [market.no_pool, market.yes_pool];
}

// Probability of YES implied by the pool, from 0 to 1. Null while the pool is empty.
export function yesPrice(market) {
  const total = market.yes_pool + market.no_pool;
  return total === 0n ? null : Number(market.no_pool * 10_000n / total) / 10_000;
}

export function sidePrice(market, side) {
  const yes = yesPrice(market);
  return yes === null ? null : side === SIDE_YES ? yes : 1 - yes;
}

export function quoteBuy(market, side, amountIn) {
  const [bought, other] = reserves(market, side);
  if (bought === 0n || other === 0n || amountIn <= 0n) return 0n;
  return buyOut(bought, other, amountIn);
}

export function quoteSell(market, side, sharesIn) {
  const [sold, other] = reserves(market, side);
  if (sold === 0n || other === 0n || sharesIn <= 0n) return 0n;
  return sellNet(sold, other, sharesIn);
}

// The smallest output a trade should accept, `toleranceBps` below the quote.
export function withSlippage(amount, toleranceBps = 200n) {
  return amount * (BPS - toleranceBps) / BPS;
}

// What `amount` shares of `side` pay once the market has left OPEN.
export function redeemValue(state, side, amount) {
  if (state === VOID) return amount / 2n;
  return (state === SETTLED_YES && side === SIDE_YES) || (state === SETTLED_NO && side === SIDE_NO) ? amount : 0n;
}

// What `collect` should pay for a position that is owed these shares: every YES+NO pair
// as credits, the rest as Share records. `redeem*` is what that rest is then worth.
export function exitPlan(owedYes, owedNo, state) {
  const pairs = owedYes < owedNo ? owedYes : owedNo;
  const yesLeft = owedYes - pairs, noLeft = owedNo - pairs;
  return {
    pairs, yesLeft, noLeft,
    redeemYes: state === OPEN ? 0n : redeemValue(state, SIDE_YES, yesLeft),
    redeemNo: state === OPEN ? 0n : redeemValue(state, SIDE_NO, noLeft),
  };
}

// Reads one member of an Aleo struct or record plaintext, without visibility or type suffix.
export function member(plaintext, name) {
  const match = new RegExp(`(?:^|[{\\s,])${name}:\\s*([^\\s,}]+)`).exec(plaintext ?? "");
  if (!match) throw new Error(`no member ${name} in ${String(plaintext).slice(0, 120)}`);
  return stripLiteral(match[1]);
}

export function stripLiteral(value) {
  return String(value).replace(/\.(private|public)$/, "").replace(/(u8|u16|u32|u64|u128|field|group|scalar)$/, "");
}

// A market mapping value as numbers and BigInts.
export function parseMarket(plaintext) {
  return {
    flight_key: member(plaintext, "flight_key"),
    threshold_minutes: Number(member(plaintext, "threshold_minutes")),
    yes_pool: BigInt(member(plaintext, "yes_pool")),
    no_pool: BigInt(member(plaintext, "no_pool")),
    state: Number(member(plaintext, "state")),
    lp_supply: BigInt(member(plaintext, "lp_supply")),
    collateral: BigInt(member(plaintext, "collateral")),
  };
}

export function parseSwapOutput(plaintext) {
  return {
    blinded: member(plaintext, "blinded"),
    kind: Number(member(plaintext, "kind")),
    market_id: Number(member(plaintext, "market_id")),
    side: Number(member(plaintext, "side")),
    amount: BigInt(member(plaintext, "amount")),
  };
}

export function parsePosition(plaintext) {
  return {
    market_id: Number(member(plaintext, "market_id")),
    lp: BigInt(member(plaintext, "lp")),
    owed_yes: BigInt(member(plaintext, "owed_yes")),
    owed_no: BigInt(member(plaintext, "owed_no")),
  };
}

// "12.5" credits -> 12500000n microcredits. Null for anything that is not a plain positive amount.
export function toMicro(text) {
  const match = /^\s*(\d{1,12})(?:\.(\d{1,6}))?\s*$/.exec(String(text));
  if (!match) return null;
  const micro = BigInt(match[1]) * MICRO + BigInt((match[2] ?? "").padEnd(6, "0"));
  return micro > 0n ? micro : null;
}

// 12500000n -> "12.5" (at most `digits` decimals, trailing zeros trimmed).
export function fromMicro(micro, digits = 2) {
  const scale = 10n ** BigInt(6 - digits);
  const rounded = (micro + scale / 2n) / scale;
  const whole = rounded / 10n ** BigInt(digits);
  const fraction = (rounded % 10n ** BigInt(digits)).toString().padStart(digits, "0").replace(/0+$/, "");
  return whole.toLocaleString("en-US") + (fraction ? "." + fraction : "");
}

// A random field literal below 2^240, from 30 random bytes.
export function randomField(bytes) {
  return BigInt("0x" + [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")) + "field";
}
