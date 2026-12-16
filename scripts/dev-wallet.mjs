// A stand-in wallet for local development: it signs whatever the Runway page asks for
// with one devnode key, through `leo execute`. Open the page with ?mode=chain&wallet=dev.
//
//   DEV_WALLET_PRIVATE_KEY=APrivateKey1... DEV_WALLET_ADDRESS=aleo1... node scripts/dev-wallet.mjs
//
// It only talks to a node on this machine and only answers pages served from this machine,
// because it approves every request without asking. Never give it a key that holds value.

import {execFile} from "node:child_process";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {promisify} from "node:util";

const run = promisify(execFile);
const port = Number(process.env.DEV_WALLET_PORT || 4174);
const endpoint = (process.env.ALEO_ENDPOINT || "http://127.0.0.1:3030").replace(/\/$/, "");
const network = process.env.ALEO_NETWORK || "testnet";
const privateKey = process.env.DEV_WALLET_PRIVATE_KEY;
const address = process.env.DEV_WALLET_ADDRESS;
const leo = process.env.LEO_BIN || "leo";
const local = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;

if (!privateKey || !address) {
  console.error("Set DEV_WALLET_PRIVATE_KEY and DEV_WALLET_ADDRESS (a devnode account).");
  process.exit(1);
}
if (!local.test(endpoint)) {
  console.error(`Refusing to sign for ${endpoint}: the dev wallet is for a local devnode only.`);
  process.exit(1);
}

// Records this wallet received, by nonce, until they are spent as an input.
const records = new Map();
const nonceOf = (plaintext) => /_nonce:\s*(\d+)group/.exec(plaintext)?.[1];
function recordType(plaintext) {
  if (/\bposition_id:/.test(plaintext)) return "PositionNFT";
  if (/\bside:/.test(plaintext)) return "Share";
  return /\bmicrocredits:/.test(plaintext) ? "credits" : null;
}

let queue = Promise.resolve();
async function execute({program, function: fn, inputs}) {
  const dir = await mkdtemp(join(tmpdir(), "dev-wallet-"));
  const out = join(dir, "execute.json");
  try {
    await run(leo, ["execute", `${program}::${fn}`, ...inputs, "--broadcast", "--devnet", "-y", "--network", network,
      "--endpoint", endpoint, `--json-output=${out}`], {cwd: dir, env: {...process.env, PRIVATE_KEY: privateKey}, timeout: 600000, maxBuffer: 1 << 26});
    const result = JSON.parse(await readFile(out, "utf8"));
    for (const input of inputs) records.delete(nonceOf(input));
    for (const output of result.outputs ?? []) {
      const name = recordType(output);
      if (name && nonceOf(output) && output.includes(`owner: ${address}`)) records.set(nonceOf(output), {program, name, plaintext: output});
    }
    console.log(new Date().toISOString(), fn, result.transaction_id);
    return {transactionId: result.transaction_id};
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
}

createServer(async (req, res) => {
  const origin = req.headers.origin;
  if (origin && !local.test(origin)) { res.writeHead(403).end(); return; }
  const headers = {"Content-Type": "application/json", "Access-Control-Allow-Origin": origin ?? "null", "Access-Control-Allow-Headers": "content-type"};
  const reply = (status, body) => { res.writeHead(status, headers); res.end(JSON.stringify(body)); };
  if (req.method === "OPTIONS") return reply(204, {});
  const url = new URL(req.url, "http://localhost");
  try {
    if (req.method === "GET" && url.pathname === "/address") return reply(200, {address});
    if (req.method === "GET" && url.pathname === "/records") {
      const program = url.searchParams.get("program");
      return reply(200, [...records.values()].filter((record) => record.program === program || record.name === "credits" && program === "credits.aleo"));
    }
    if (req.method === "POST" && url.pathname === "/execute") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const request = JSON.parse(body);
      if (typeof request.program !== "string" || typeof request.function !== "string" || !Array.isArray(request.inputs) ||
          !request.inputs.every((input) => typeof input === "string")) return reply(400, {error: "program, function and string inputs are required"});
      // One transaction at a time: they all spend from the same account.
      const result = queue.then(() => execute(request));
      queue = result.catch(() => {});
      return reply(200, await result);
    }
    reply(404, {error: "not found"});
  } catch (error) {
    reply(500, {error: String(error.stderr ?? error.message).replace(/\x1b\[[0-9;]*m/g, "").slice(-400)});
  }
}).listen(port, "127.0.0.1", () => console.log(`Dev wallet for ${address} on http://127.0.0.1:${port} -> ${endpoint}`));
