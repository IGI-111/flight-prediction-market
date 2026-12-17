// Wallet bridge for Runway: connects Shield or Leo Wallet through Provable's wallet adapters
// (loaded as ES modules, no build step) and exposes a tiny API on `window.runwayChain`.
// runway-chain.js listens for the "runway-wallet" event to re-render.
//
// Shield can fill three kinds of input itself, so the page never sees them: a private record
// it picks (`recordInput`), the blinding factor of a swap (`blindingInput`) and the proof that
// the signer is not on the token's freeze list (`proofInput`, needed to pay with a private
// USDCx record). With a wallet that cannot, the page pays from the public balance and keeps
// its own factors.

const ADAPTERS = "https://esm.sh/@provablehq/aleo-wallet-adapter-";
const TX_FEE_MICROCREDITS = 100000; // 0.1 credits: plenty for these transitions
const FINAL_OK = new Set(["accepted", "confirmed", "completed", "finalized"]);
const FINAL_BAD = new Set(["failed", "rejected", "aborted", "expired", "cancelled", "refunded"]);
const BLINDING = "program-scoped-blinding-factor";
const EXCLUSION = "program-freezelist-exclusion-proof";
// Where each swap function takes its blinding factor (0-based input position).
const BLINDING_SITES = {buy: 1, buy_public: 0, sell: 1, claim_shares: 0, claim_usdcx: 0};
// Where the functions paid with a private USDCx record take the freeze-list proof.
const PROOF_SITES = {buy: 7, add_liquidity: 5};

// ?wallet=dev swaps the browser wallet for scripts/dev-wallet.mjs (local devnode only).
const DEV_WALLET = new URLSearchParams(location.search).get("wallet") === "dev" ? "http://127.0.0.1:4174" : null;

let adapters = [];
let active = null;
let config = null;
let loading = null;
let derived = false;

const emit = () => window.dispatchEvent(new CustomEvent("runway-wallet"));

// The parts of a wallet adapter this page uses, backed by the dev wallet server.
function devAdapter(base) {
  const call = async (path, body) => {
    const response = await fetch(base + path, body ? {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify(body)} : undefined);
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? "The dev wallet failed.");
    return result;
  };
  return {
    name: "Dev wallet",
    readyState: "installed",
    account: null,
    async connect() { this.account = await call("/address"); },
    async disconnect() { this.account = null; },
    executeTransaction: ({program, function: fn, inputs}) => call("/execute", {program, function: fn, inputs}),
    // `leo execute` only returns once the transaction is in a block.
    transactionStatus: async (transactionId) => ({status: "accepted", transactionId}),
    requestRecords: async (program) => (await call(`/records?program=${encodeURIComponent(program)}`))
      .map((record) => ({recordName: record.name, recordPlaintext: record.plaintext, spent: false})),
  };
}

async function loadAdapters() {
  if (!loading) loading = (async () => {
    if (DEV_WALLET) return adapters = [devAdapter(DEV_WALLET)];
    const results = await Promise.allSettled([
      import(ADAPTERS + "shield@1.6.0").then((m) => new m.ShieldWalletAdapter({appName: "Runway"})),
      import(ADAPTERS + "leo@1.1.5").then((m) => new m.LeoWalletAdapter({appName: "Runway"})),
    ]);
    adapters = results.filter((r) => r.status === "fulfilled").map((r) => r.value);
    for (const r of results) if (r.status === "rejected") console.warn("wallet adapter failed to load", r.reason);
    for (const a of adapters) a.on?.("readyStateChange", emit);
    return adapters;
  })();
  return loading;
}

function installed() {
  return adapters.filter((a) => String(a.readyState).toLowerCase() === "installed");
}

const strip = (value) => String(value).replace(/\.(private|public)$/, "");

// One shape for the records of every wallet: `fields` without visibility suffixes, and
// `input`, the value to put in a transaction's record slot.
function normalizeRecord(raw, program) {
  const plaintext = typeof raw === "string" ? raw : raw.recordPlaintext ?? raw.plaintext ?? null;
  let fields = raw.recordView?.fields ?? raw.data ?? null;
  if (!fields && plaintext) {
    fields = Object.fromEntries([...plaintext.matchAll(/([a-z_]+):\s*([^\s,}]+)/g)].map((m) => [m[1], m[2]]));
  }
  const name = raw.recordName ?? raw.recordname ?? raw.name ?? null;
  const input = raw.uid ? {type: "record", program, recordname: name, uid: raw.uid} : plaintext;
  return {
    name,
    spent: raw.spent === true,
    fields: Object.fromEntries(Object.entries(fields ?? {}).map(([key, value]) => [key, strip(value)])),
    input,
  };
}

const runwayChain = {
  get address() { return active?.account?.address ?? null; },
  get walletName() { return active?.name ?? null; },
  get available() { return installed().map((a) => a.name); },
  /** True when the wallet picks private records and derives blinding factors and proofs itself. */
  get privateInputs() { return derived; },

  setConfig(c) { config = c; },

  async connect() {
    await loadAdapters();
    // Detection polls for the injected provider; give it a moment on first use.
    for (let i = 0; i < 10 && !installed().length; i++) await new Promise((r) => setTimeout(r, 200));
    const choice = installed()[0];
    if (!choice) throw new Error("No Aleo wallet found. Install Shield (shield.app) or Leo Wallet, then reload.");
    const network = config?.network === "mainnet" ? "mainnet" : "testnet";
    const programs = config ? [config.market_program_id, config.token.program, "credits.aleo"] : undefined;
    const supported = await choice.algorithmsSupported?.().catch(() => []) ?? [];
    derived = Boolean(config) && supported.includes(BLINDING) && supported.includes(EXCLUSION);
    if (derived) {
      const algorithmsAllowed = [
        ...Object.entries(BLINDING_SITES).map(([fn, inputPosition]) =>
          ({algorithm: BLINDING, program: config.market_program_id, function: fn, inputPosition})),
        ...Object.entries(PROOF_SITES).map(([fn, inputPosition]) =>
          ({algorithm: EXCLUSION, program: config.market_program_id, function: fn, inputPosition,
            argConstraints: {freezelistProgram: [config.token.freezelist]}})),
      ];
      try {
        await choice.connect(network, "AUTO_DECRYPT", programs, {algorithmsAllowed});
      } catch (error) {
        // Keep the wallet usable if it turns the grant down: fall back to page-held factors.
        console.warn("wallet refused derived inputs; continuing without them", error);
        derived = false;
      }
    }
    if (!choice.account) await choice.connect(network, "AUTO_DECRYPT", programs);
    active = choice;
    active.on?.("disconnect", () => { active = null; derived = false; emit(); });
    active.on?.("accountChange", emit);
    emit();
    return this.address;
  },

  async disconnect() {
    try { await active?.disconnect(); } finally { active = null; derived = false; emit(); }
  },

  /** Executes `fn` from the connected wallet; returns the wallet's transaction id. */
  async execute(fn, inputs, program = config.market_program_id) {
    if (!active) throw new Error("Connect a wallet first.");
    const {transactionId} = await active.executeTransaction({
      program,
      function: fn,
      inputs,
      fee: TX_FEE_MICROCREDITS,
      privateFee: false,
    });
    return transactionId;
  },

  /** Unspent records of `recordName` in `program`, as `{name, fields, input}`. */
  async records(recordName, program = config.market_program_id) {
    if (!active) return [];
    const raw = await active.requestRecords(program, true, "unspent");
    return (raw ?? []).map((record) => normalizeRecord(record, program))
      .filter((record) => !record.spent && record.input && (!record.name || record.name === recordName));
  },

  /** A record slot the wallet fills with any unspent record matching `filters`. Shield only. */
  recordInput(program, recordname, filters) {
    return derived ? {type: "record", program, recordname, filters} : null;
  },

  /**
   * The blinding factor slot of a swap. "issue" starts a new swap; "resolve" recovers the
   * factor of the swap stored under the public `blinded` address. Null when the wallet
   * cannot derive it, in which case the page supplies its own factor.
   */
  blindingInput(mode, blinded) {
    if (!derived) return null;
    const args = {
      mode: {type: "string", value: mode},
      membershipProgram: {type: "string", value: config.market_program_id},
      membershipMapping: {type: "string", value: "used_blinded_addresses"},
    };
    if (mode === "resolve") args.targetAddress = {type: "address", value: blinded};
    return {type: "derived", algorithm: BLINDING, args};
  },

  /** The freeze-list proof slot of a private USDCx payment, for the signer. Shield only. */
  proofInput() {
    return derived ? {type: "derived", algorithm: EXCLUSION, args: {freezelistProgram: {type: "string", value: config.token.freezelist}}} : null;
  },

  /** Polls the wallet until the transaction is final. Resolves with the final status. */
  async waitForTx(txId, {timeoutMs = 240000, onStatus} = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const res = await active.transactionStatus(txId);
        const status = String(res?.status ?? "").toLowerCase();
        onStatus?.(status);
        if (FINAL_OK.has(status)) return {ok: true, status, id: res.transactionId ?? txId};
        if (FINAL_BAD.has(status)) return {ok: false, status, error: res.error, id: res.transactionId ?? txId};
      } catch (e) {
        console.debug("transactionStatus", e);
      }
      await new Promise((r) => setTimeout(r, 3000));
    }
    return {ok: false, status: "timeout"};
  },
};

window.runwayChain = runwayChain;
loadAdapters().then(emit);
emit();
