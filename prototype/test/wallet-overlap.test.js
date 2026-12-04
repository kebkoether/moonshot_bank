// A wallet loads its Soroban tokens and DeFi positions while its trustlines
// are being priced, not after.
//
// GET /api/v1/account/:address used to do every step after the one before:
// price each trustline, then read the registered Soroban tokens, then
// discover the rest, then ask every DeFi adapter. None of the last three
// needs the trustline prices. Cold, on mainnet wallets: a wallet with 805
// trustlines spent 11.2 s pricing them and 3.1 s more on DeFi (14.3 s); a
// 12-trustline wallet 0.5 s and then 4.4 s on discovery and DeFi.

const { request } = require("./helpers");

const test = require("node:test");
const assert = require("node:assert/strict");

const ME = "GBZ6ERCS6ZJE6C46MNB4245JBGRT4VUXGYOEOHRX5S5CDPX23LXKKIUV";
const ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";

// What happened, in order.
let log;
const mark = (what) => log.push(what);
const startedAll = () => ["soroban", "discovery", "defi"].every((w) => log.includes(`${w} started`));

// Trustline pricing finishes only once the other three reads have started,
// or after 1.5 s if they don't (then the order shows they waited), and takes
// 50 ms more, as a real one does: a read that fails meanwhile is a rejection
// nothing handles yet, unless the route caught it when it started it.
async function slowPrice() {
  mark("pricing started");
  const t0 = Date.now();
  while (!startedAll() && Date.now() - t0 < 1500) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 50));
  mark("pricing finished");
  return { usd: 2, change24h: 0, source: "test" };
}

// Every upstream read is a fake. server.js takes these at require time.
let soroban = async () => [{ type: "soroban", asset: { code: "SOLVBTC" }, balance: "1", valueUSD: 100 }];
let discovery = async () => [];
require("../lib/xlm-price").getXLMPrice = async () => ({ usd: 0.25, change24h: 0 });
require("../lib/token-resolver").resolveSorobanTokens = async (...a) => { mark("soroban started"); return soroban(...a); };
require("../lib/contract-discovery").discoverSorobanTokens = async (...a) => { mark("discovery started"); return discovery(...a); };
const pricing = require("../lib/pricing-engine");
pricing.primeKnownPrices = async () => {};
pricing.priceClassicAsset = slowPrice;
const { Horizon } = require("@stellar/stellar-sdk");
Horizon.Server.prototype.loadAccount = async () => ({
  account_id: ME, subentry_count: 1, num_sponsoring: 0, num_sponsored: 0, last_modified_ledger: 1,
  balances: [
    { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: ISSUER, balance: "10.0000000", limit: "1000", is_authorized: true },
    { asset_type: "native", balance: "100.0000000", selling_liabilities: "0.0000000", buying_liabilities: "0.0000000" },
  ],
});

const { app, PROTOCOL_ADAPTERS } = require("../server.js");
const realAdapters = PROTOCOL_ADAPTERS.splice(0);
let defiAdapter;
PROTOCOL_ADAPTERS.push({
  protocolId: "fake", name: "Fake", type: "vault",
  isConfigured: () => defiAdapter.isConfigured(),
  getPositions: async (...a) => { mark("defi started"); return defiAdapter.getPositions(...a); },
});

let unhandled;
const onUnhandled = (e) => unhandled.push(e);
test.beforeEach(() => {
  log = [];
  unhandled = [];
  soroban = async () => [{ type: "soroban", asset: { code: "SOLVBTC" }, balance: "1", valueUSD: 100 }];
  discovery = async () => [];
  defiAdapter = { isConfigured: () => true, getPositions: async () => [{ protocol: "fake", type: "vault", valueUSD: 1000 }] };
  process.on("unhandledRejection", onUnhandled);
});
test.afterEach(() => process.off("unhandledRejection", onUnhandled));
test.after(() => { PROTOCOL_ADAPTERS.splice(0, PROTOCOL_ADAPTERS.length, ...realAdapters); });

test("the Soroban token reads and the DeFi adapters start before the trustlines are priced", async () => {
  const res = await request(app, "GET", `/api/v1/account/${ME}`);
  assert.equal(res.status, 200);
  const finished = log.indexOf("pricing finished");
  for (const w of ["soroban", "discovery", "defi"]) {
    assert.ok(log.indexOf(`${w} started`) < finished, `${w} started before pricing finished: ${log.join(" → ")}`);
  }
  // The answer is what it was: XLM 100 × 0.25 + USDC 10 × 2 + the Soroban
  // token 100 + the DeFi position 1,000.
  const body = res.body;
  assert.equal(body.totalValueUSD, 25 + 20 + 100 + 1000);
  assert.deepEqual(body.balances.map((b) => b.asset?.code || b.type), ["SOLVBTC", "XLM", "USDC"]);
  assert.equal(body.defiPositions.length, 1);
  assert.equal(body.sorobanTokenCount, 1);
  assert.deepEqual(body.defiDegraded, []);
  assert.deepEqual(unhandled, []);
});

test("a Soroban read that fails early is logged and left out, as before; nothing goes unhandled", async () => {
  soroban = async () => { throw new Error("RPC down"); };
  discovery = async () => { throw new Error("Horizon down"); };
  const res = await request(app, "GET", `/api/v1/account/${ME}`);
  assert.equal(res.status, 200);
  const body = res.body;
  assert.equal(body.sorobanTokenCount, 0);
  assert.equal(body.totalValueUSD, 25 + 20 + 1000);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(unhandled, []);
});

test("if the DeFi step itself fails, the wallet fails as before (500); nothing goes unhandled", async () => {
  // Not an adapter failing (that's caught and reported as degraded): the
  // step around them, here on an answer that isn't a list. It fails at once,
  // long before the route reaches it.
  defiAdapter = { isConfigured: () => true, getPositions: async () => 42 };
  const res = await request(app, "GET", `/api/v1/account/${ME}`);
  assert.equal(res.status, 500);
  assert.deepEqual(res.body, { error: "Failed to fetch account data" });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(unhandled, []);
});
