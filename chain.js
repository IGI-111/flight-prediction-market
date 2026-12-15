// Wallet bridge for Runway: connects Shield or Leo Wallet through Provable's wallet adaptors
// (loaded as ES modules, no build step) and exposes a tiny API on `window.runwayChain`.
// runway.js listens for the "runway-wallet" event to re-render.

const ADAPTORS = "https://esm.sh/@provablehq/aleo-wallet-adaptor-";
const TX_FEE_MICROCREDITS = 100000; // 0.1 credits: plenty for these public transitions
const FINAL_OK = new Set(["accepted", "confirmed", "completed", "finalized"]);
const FINAL_BAD = new Set(["failed", "rejected", "aborted", "expired", "cancelled", "refunded"]);

let adapters = [];
let active = null;
let config = null;
let loading = null;

const emit = () => window.dispatchEvent(new CustomEvent("runway-wallet"));

async function loadAdapters() {
  if (!loading) loading = (async () => {
    const results = await Promise.allSettled([
      import(ADAPTORS + "shield@1.0.1").then((m) => new m.ShieldWalletAdapter()),
      import(ADAPTORS + "leo@1.0.1").then((m) => new m.LeoWalletAdapter({appName: "Runway"})),
    ]);
    adapters = results.filter((r) => r.status === "fulfilled").map((r) => r.value);
    for (const r of results) if (r.status === "rejected") console.warn("wallet adaptor failed to load", r.reason);
    for (const a of adapters) a.on?.("readyStateChange", emit);
    return adapters;
  })();
  return loading;
}

function installed() {
  return adapters.filter((a) => String(a.readyState).toLowerCase() === "installed");
}

const runwayChain = {
  get address() { return active?.account?.address ?? null; },
  get walletName() { return active?.name ?? null; },
  get available() { return installed().map((a) => a.name); },

  setConfig(c) { config = c; },

  async connect() {
    await loadAdapters();
    // Detection polls for the injected provider; give it a moment on first use.
    for (let i = 0; i < 10 && !installed().length; i++) await new Promise((r) => setTimeout(r, 200));
    const choice = installed()[0];
    if (!choice) throw new Error("No Aleo wallet found. Install Shield (shield.app) or Leo Wallet, then reload.");
    const network = config?.network === "mainnet" ? "mainnet" : "testnet";
    await choice.connect(network, "NO_DECRYPT", config ? [config.program_id, "credits.aleo"] : undefined);
    active = choice;
    active.on?.("disconnect", () => { active = null; emit(); });
    active.on?.("accountChange", emit);
    emit();
    return this.address;
  },

  async disconnect() {
    try { await active?.disconnect(); } finally { active = null; emit(); }
  },

  /** Executes `fn` on the market program from the connected wallet; returns the tx id. */
  async execute(fn, inputs) {
    if (!active) throw new Error("Connect a wallet first.");
    const {transactionId} = await active.executeTransaction({
      program: config.program_id,
      function: fn,
      inputs,
      fee: TX_FEE_MICROCREDITS,
      privateFee: false,
    });
    return transactionId;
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
