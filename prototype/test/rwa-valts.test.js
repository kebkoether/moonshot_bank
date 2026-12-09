// VALTS on the RWA tab: Victory Park Capital's AltsABF Tokenized Feeder Fund,
// tokenized by Tradable on Stellar (Soroban contract CBTSHA...LBP5, created
// 2026-10-07).
//
// Its market cap is the token's on-chain total_supply × the NAV its own
// contract publishes: on mainnet, 2026-12-09, 19,948,744.0705490 VALTS at
// nav() = { value: 10051520, decimals: 7, timestamp: 1795131964 }, so
// $1.005152 a token set 2026-11-19: about $20.1M.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { xdr, nativeToScVal } = require("@stellar/stellar-sdk");

const VALTS = "CBTSHAETJF2SRWWIT6APRRCO6VTH6MEQLALJYECSYLFFNMNKZAL2LBP5";
const SLUG = "valts-cbtsha";

/** nav()'s answer, as the contract gives it. */
const navScVal = (value, decimals, timestamp) => xdr.ScVal.scvMap([
  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("decimals"), val: xdr.ScVal.scvU32(decimals) }),
  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("timestamp"), val: nativeToScVal(BigInt(timestamp), { type: "u64" }) }),
  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("value"), val: nativeToScVal(BigInt(value), { type: "i128" }) }),
]);

// No real network. The fetcher takes the RPC helpers at require time, so the
// fakes go in first.
const rpc = require("../lib/soroban-rpc");
let nav = () => navScVal(10051520, 7, 1795131964);
const asked = [];
rpc.getTokenSupply = async (contractId, decimals) => (contractId === VALTS && decimals === 7 ? 19948744.070549 : NaN);
rpc.simulateContractCall = async (contractId, method) => {
  asked.push(`${method}@${contractId}`);
  if (contractId !== VALTS || method !== "nav") throw new Error("no such call");
  return nav();
};
const aggregator = require("../lib/soroswap-aggregator");
aggregator.priceClassicAssetViaSACInUSD = async () => null;
aggregator.priceSorobanTokenInUSD = async () => null;

const realFetch = global.fetch;
let keepAlive;
test.before(() => {
  keepAlive = setInterval(() => {}, 1000);
  global.fetch = async (url, ...rest) => {
    if (String(url).startsWith("http://127.0.0.1")) return realFetch(url, ...rest);
    return { ok: false, status: 503, json: async () => ({}), text: async () => "" };
  };
});
test.after(() => {
  global.fetch = realFetch;
  clearInterval(keepAlive);
});

const fetcher = require("../lib/rwa-yield-fetcher");

test("VALTS is on the RWA tab, under Private Credit, by its contract", () => {
  const catalog = JSON.parse(fs.readFileSync(path.join(__dirname, "../public/rwa-catalog.json"), "utf8"));
  const found = catalog.categories.flatMap((c) => c.assets.map((a) => ({ ...a, category: c.id }))).filter((a) => a.code === "VALTS");
  assert.equal(found.length, 1);
  const [a] = found;
  assert.equal(a.category, "private-credit");
  assert.equal(a.contractId, VALTS);
  assert.equal(a.issuer, undefined, "a Soroban token: contractId, not issuer");
  assert.equal(a.classicIssuer, undefined, "not a classic asset's contract");
  assert.match(a.issuerName, /Victory Park Capital/);
  assert.match(a.issuerName, /Tradable/);
  assert.equal(a.peg, undefined, "priced at its NAV, not a peg");
});

// A NAV that can't be read, or isn't a positive amount, gives no market cap
// rather than a wrong one. (Before the success case: a refresh keeps the last
// good value for a day.)
test("no readable NAV, no market cap", async () => {
  for (const bad of [
    () => { throw new Error("Simulation failed: HostError"); },
    () => navScVal(0, 7, 1795131964),
    () => navScVal(-10051520, 7, 1795131964),
    () => navScVal(10051520, 40, 1795131964),
    () => xdr.ScVal.scvU32(7),
  ]) {
    nav = bad;
    await fetcher.refreshAll();
    assert.equal(fetcher.getFreshYield(SLUG), null, String(bad));
  }
  assert.ok(asked.includes(`nav@${VALTS}`), "it asked the contract for its NAV");
});

test("its market cap: on-chain supply × the NAV its contract publishes, on the RWA tab", async () => {
  nav = () => navScVal(10051520, 7, 1795131964);
  await fetcher.refreshAll();
  const { app } = require("../server.js");
  const server = app.listen(0);
  let stats;
  try {
    const res = await realFetch(`http://127.0.0.1:${server.address().port}/api/v1/rwa-stats`);
    assert.equal(res.status, 200);
    stats = (await res.json()).stats;
  } finally {
    server.close();
  }
  const v = stats[SLUG];
  assert.ok(v, "the tab has VALTS's figures");
  assert.equal(v.supplyTokens, 19948744.070549);
  assert.equal(v.marketCap, "$20.1M"); // 19,948,744.07 × 1.005152
  assert.equal(v.tvlSource, "Soroban total_supply × the NAV its contract publishes ($1.005152, set 2026-11-19)");
  assert.equal(v.yield7d, null, "no published yield");
});
