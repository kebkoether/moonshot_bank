// SWEEP on the RWA tab: the State Street Galaxy Onchain Liquidity Sweep Fund,
// tokenized by Galaxy on Stellar (Soroban contract CB6PIA...ILW3, created
// 2026-09-22).
//
// Its market cap is the token's on-chain total_supply × the NAV the fund's
// contract holds: on mainnet, 2026-12-09, 73,848,181.79059416 SWEEP at
// get_nav_data().actual_nav = 101980212 (8 decimals, as the token: $1.01980212),
// set 1796810124 (2026-12-09): about $75.3M, as rwa.xyz shows for Galaxy.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { xdr, nativeToScVal } = require("@stellar/stellar-sdk");

const SWEEP = "CB6PIAMD6VPZEI7CMS4PMN6RL5LBTRNAO2ICB7SFXATKKIETOWFZILW3";
const SLUG = "sweep-cb6pia";

/** get_nav_data()'s answer, as the contract gives it (the fields read). */
const navData = (actualNav, ludt = 1796810124) => xdr.ScVal.scvMap([
  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("actual_nav"), val: nativeToScVal(BigInt(actualNav), { type: "i128" }) }),
  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("actual_nav_ludt"), val: nativeToScVal(BigInt(ludt), { type: "u64" }) }),
  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("expected_nav"), val: nativeToScVal(101989361n, { type: "i128" }) }),
]);

// No real network. The fakes go in before anything requires the fetcher.
const rpc = require("../lib/soroban-rpc");
let nav = () => navData(101980212);
let supply = 73848181.79059416;
const asked = [];
rpc.getTokenSupply = async (contractId, decimals) => (contractId === SWEEP && decimals === 8 ? supply : NaN);
rpc.simulateContractCall = async (contractId, method) => {
  asked.push(`${method}@${contractId}`);
  if (contractId !== SWEEP || method !== "get_nav_data") throw new Error("no such call");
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

test("SWEEP is on the RWA tab, under U.S. Tokenized Treasuries, by its contract", () => {
  const catalog = JSON.parse(fs.readFileSync(path.join(__dirname, "../public/rwa-catalog.json"), "utf8"));
  const found = catalog.categories.flatMap((c) => c.assets.map((a) => ({ ...a, category: c.id }))).filter((a) => a.code === "SWEEP");
  assert.equal(found.length, 1);
  const [a] = found;
  assert.equal(a.category, "us-treasuries");
  assert.equal(a.contractId, SWEEP);
  assert.equal(a.issuer, undefined, "a Soroban token: contractId, not issuer");
  assert.equal(a.classicIssuer, undefined, "not a classic asset's contract");
  assert.match(a.issuerName, /State Street/);
  assert.match(a.issuerName, /Galaxy/);
  assert.equal(a.peg, undefined, "valued at its NAV, not a peg");
});

// A NAV that can't be read, or isn't near $1 at 8 decimals, gives no market
// cap rather than a wrong one. (Before the success case: a refresh keeps the
// last good value for a day.)
test("no believable NAV, no market cap", async () => {
  for (const bad of [
    () => { throw new Error("Simulation failed: HostError"); },
    () => navData(0),
    () => navData(-101980212),
    () => navData(1019802120000000000n), // the 18 decimals its docs claim
    () => navData(1019802120), // ten times too big
    () => navData(10198021), // ten times too small
    () => xdr.ScVal.scvU32(8),
  ]) {
    nav = bad;
    await fetcher.refreshAll();
    assert.equal(fetcher.getFreshYield(SLUG), null, String(bad));
  }
  // Nor without a supply.
  nav = () => navData(101980212);
  supply = NaN;
  await fetcher.refreshAll();
  assert.equal(fetcher.getFreshYield(SLUG), null, "no supply");
  supply = 73848181.79059416;
  assert.ok(asked.includes(`get_nav_data@${SWEEP}`), "it asked the contract for its NAV");
});

test("its market cap: on-chain supply × the fund's NAV in its contract, on the RWA tab", async () => {
  nav = () => navData(101980212);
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
  assert.ok(v, "the tab has SWEEP's figures");
  assert.equal(v.supplyTokens, 73848181.79059416);
  assert.equal(v.marketCap, "$75.3M"); // 73,848,181.79 × 1.01980212
  assert.equal(v.tvlSource, "Soroban total_supply × the fund's NAV in its contract ($1.01980212, 2026-12-09)");
  assert.equal(v.yield7d, null, "no published yield");
});
