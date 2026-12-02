// The RWA tab when CoinGecko can't be reached.
//
// CoinGecko's free tier rate-limits the server's shared IP, often for minutes
// after a restart. The RWA route then got no price for the classic assets
// CoinGecko prices, and kept that answer for its full 5 minutes:
// - 2026-12-01: EURCV had no market cap ("—") for over 10 minutes after a
//   deploy, though Horizon had its supply;
// - 2026-11-05: BENJI fell back to the curated $822M from June for ~6 minutes.
// Now an answer with a miss is kept 30 s, and an asset whose value is its peg
// by design (catalog "peg") is valued at its peg meanwhile, and says so.

require("./helpers");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const CATALOG_PATH = path.join(__dirname, "../public/rwa-catalog.json");
const catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, "utf8"));
const assets = catalog.categories.flatMap((c) => c.assets);
const byCode = Object.fromEntries(assets.map((a) => [a.code, a]));

// ── The catalog ─────────────────────────────────────────────────────────────

test("the pegged assets: the $1-a-share money funds and the fiat stablecoins CoinGecko prices", () => {
  const pegged = Object.fromEntries(assets.filter((a) => a.peg).map((a) => [a.code, a.peg]));
  assert.deepEqual(pegged, { BENJI: "USD", WTGX: "USD", PYUSD: "USD", USDT0: "USD", EURC: "EUR", EURCV: "EUR" });
  // A peg is only read for classic assets (the Horizon supply × price layer).
  for (const code of Object.keys(pegged)) assert.ok(byCode[code].issuer || byCode[code].classicIssuer, code);
});

// ── The route ───────────────────────────────────────────────────────────────

// Three assets: EURCV (EUR peg), BENJI (USD peg, curated $822M from June),
// USDY (no peg: its price moves).
const ISSUER = {
  EURCV: byCode.EURCV.classicIssuer,
  BENJI: byCode.BENJI.issuer,
  USDY: byCode.USDY.issuer,
};
const SUPPLY = { EURCV: "15030600.0000000", BENJI: "1300000000.0000000", USDY: "467000000.0000000" };
const record = (code) => ({
  asset_code: code, asset_issuer: ISSUER[code],
  balances: { authorized: SUPPLY[code], authorized_to_maintain_liabilities: "0.0000000", unauthorized: "0.0000000" },
  claimable_balances_amount: "0.0000000", liquidity_pools_amount: "0.0000000", contracts_amount: "0.0000000",
});
const CG = {
  "societe-generale-forge-eurcv": { usd: 1.2, usd_24h_change: 0 },
  "franklin-templeton-benji": { usd: 1, usd_24h_change: 0 },
  "ondo-us-dollar-yield": { usd: 1.15, usd_24h_change: 0 },
};
const EUR_USD = 1.05; // the yield fetcher's EUR/USD

let cgDown = true;          // CoinGecko answers 429
let horizonDown = new Set(); // codes whose /assets read fails
let cgAsked = 0;
let now = Date.parse("2026-12-01T09:00:00Z");

// Only what the route reads is real: the catalog is cut to the three assets,
// and Horizon, CoinGecko, the order books, the AMM pools, the XLM price and
// the EUR/USD rate are fakes. The XLM price and the order-book pricer are
// taken by server.js at require time, so they're replaced first.
require("../lib/xlm-price").getXLMPrice = async () => ({ usd: 0.12, change24h: 0 });
require("../lib/sdex-price").createSdexPricer = () => async () => null;
const aggregator = require("../lib/soroswap-aggregator");
aggregator.priceClassicAssetViaSACInUSD = async () => null;
const rwaYieldFetcher = require("../lib/rwa-yield-fetcher");
const realStatus = rwaYieldFetcher.getStatus;
rwaYieldFetcher.getStatus = () => ({ ...realStatus(), prices: { eurUsd: EUR_USD } });

const realFetch = global.fetch;
const realRead = fs.readFileSync;
const realNow = Date.now;
let keepAlive;
test.before(() => {
  keepAlive = setInterval(() => {}, 1000); // the CoinGecko micro-batch timer is unref()'d
  Date.now = () => now;
  fs.readFileSync = (p, ...rest) => (p === CATALOG_PATH
    ? JSON.stringify({ categories: [{ name: "Test", assets: [byCode.EURCV, byCode.BENJI, byCode.USDY] }] })
    : realRead(p, ...rest));
  global.fetch = async (url, ...rest) => {
    const u = String(url);
    if (u.startsWith("http://127.0.0.1")) return realFetch(url, ...rest);
    if (u.includes("/assets?asset_code=")) {
      const code = new URL(u).searchParams.get("asset_code");
      if (horizonDown.has(code)) return { ok: false, status: 503, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ _embedded: { records: ISSUER[code] ? [record(code)] : [] } }) };
    }
    if (u.includes("/simple/price")) {
      cgAsked++;
      if (cgDown) return { ok: false, status: 429, json: async () => ({}) };
      const ids = decodeURIComponent(new URL(u).searchParams.get("ids") || "").split(",");
      const body = Object.fromEntries(ids.filter((id) => CG[id]).map((id) => [id, { ...CG[id], last_updated_at: Math.floor(now / 1000) }]));
      return { ok: true, status: 200, json: async () => body };
    }
    return { ok: false, status: 503, json: async () => ({}), text: async () => "" };
  };
});
test.after(() => {
  global.fetch = realFetch;
  fs.readFileSync = realRead;
  Date.now = realNow;
  rwaYieldFetcher.getStatus = realStatus;
  clearInterval(keepAlive);
});

async function rwaStats() {
  const { app } = require("../server.js");
  const server = app.listen(0);
  try {
    const res = await realFetch(`http://127.0.0.1:${server.address().port}/api/v1/rwa-stats`);
    assert.equal(res.status, 200);
    const body = await res.json();
    return { stats: body.stats, asOf: body.asOf, maxAge: Number(/max-age=(\d+)/.exec(res.headers.get("cache-control"))[1]) };
  } finally {
    server.close();
  }
}

test("CoinGecko refusing after a restart: pegged assets at their peg, the answer kept 30 s, then the market price", async () => {
  cgDown = true;
  let r = await rwaStats();
  const eurcv = r.stats["eurcv-cankby"];
  assert.equal(eurcv.supplyTokens, 15030600);
  assert.equal(eurcv.marketCap, "$15.8M"); // 15,030,600 × 1.05
  assert.equal(eurcv.tvlSource, "Horizon (supply × EUR/USD: no market price just now)");
  // The server dates a market cap by the real clock (new Date()), not the
  // Date.now() this test sets: today's date, whatever day it runs.
  assert.equal(eurcv.marketCapAsOf, new Date().toISOString().slice(0, 10));
  const benji = r.stats["benji-gbhngl"];
  assert.equal(benji.marketCap, "$1.30B"); // not June's curated $822M
  assert.equal(benji.tvlSource, "Horizon (supply × $1: no market price just now)");
  // USDY has no peg: no price, no market cap (its curated value is null).
  const usdy = r.stats["usdy-gajmpx"];
  assert.equal(usdy.supplyTokens, 467000000);
  assert.equal(usdy.marketCap, null);
  assert.equal(r.maxAge, 30);

  // Within 30 s the same answer is served; CoinGecko isn't asked again.
  const asked = cgAsked;
  now += 20_000;
  cgDown = false;
  const again = await rwaStats();
  assert.equal(again.asOf, r.asOf);
  assert.equal(cgAsked, asked);

  // After 30 s it's worked out again, and CoinGecko answers: market prices.
  now += 11_000;
  r = await rwaStats();
  assert.notEqual(r.asOf, again.asOf);
  assert.equal(r.stats["eurcv-cankby"].marketCap, "$18.0M"); // × 1.20, CoinGecko's, not the peg's 1.05
  assert.equal(r.stats["eurcv-cankby"].tvlSource, "Horizon (supply × price)");
  assert.equal(r.stats["benji-gbhngl"].tvlSource, "Horizon (supply × price)");
  assert.equal(r.stats["usdy-gajmpx"].marketCap, "$537.0M"); // 467M × 1.15
  assert.equal(r.maxAge, 300);

  // A full answer is kept the full 5 minutes.
  now += 4 * 60_000;
  assert.equal((await rwaStats()).asOf, r.asOf);
});

test("a Horizon read that fails is a miss too: no peg value without a supply, kept 30 s", async () => {
  now += 10 * 60_000;
  horizonDown = new Set(["EURCV"]);
  let r = await rwaStats();
  assert.equal(r.stats["eurcv-cankby"].marketCap, null);
  assert.equal(r.stats["eurcv-cankby"].supplyTokens, null);
  assert.equal(r.stats["benji-gbhngl"].tvlSource, "Horizon (supply × price)");
  assert.equal(r.maxAge, 30);
  horizonDown = new Set();
  now += 31_000;
  r = await rwaStats();
  assert.equal(r.stats["eurcv-cankby"].marketCap, "$18.0M");
  assert.equal(r.maxAge, 300);
});

test("a EUR peg with no EUR/USD rate gives no value", async (t) => {
  // Past the 15 minutes the pricing engine serves CoinGecko's last price for.
  now += 20 * 60_000;
  cgDown = true;
  t.mock.method(rwaYieldFetcher, "getStatus", () => ({ prices: { eurUsd: null } }));
  const r = await rwaStats();
  assert.equal(r.stats["eurcv-cankby"].supplyTokens, 15030600);
  assert.equal(r.stats["eurcv-cankby"].marketCap, null);
  assert.equal(r.stats["benji-gbhngl"].marketCap, "$1.30B");
  assert.equal(r.maxAge, 30);
  cgDown = false;
});
