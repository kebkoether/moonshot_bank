// NYALA's two bonds that investors hold, on the RWA tab: DN Group AG's 10%
// bond 2026/2033 (DN) and Cometum's SpaceX Token (SPX), EUR 1,000 each.
//
// Each bond's whole issue went at issuance to one account, which hands units
// out to investors as they buy. On 2026-12-10 that account still held 102,809
// of DN's 110,000 and 16,462 of SPX's 20,000, so investors held 7,191 DN
// (207 holders) and 3,538 SPX (100). Counting every unit issued would put DN
// at about $120M; investors hold about $7.8M. The market cap is the face
// value of what investors hold (lib/face-value.js).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const HORIZON = "https://horizon.stellar.org";
const BONDS = {
  DN: { issuer: "GA2VCYYSSKH2Z7TVUSJVEUHCEKQSRL4OBKWE6GVWEMPNCO3RWCDLRXAF", dist: "GBMFVIRDDCNCIBZ24KYXHVKIGYVILVUAY6QGR4R6H2HJ66MHMJPTJJA4", issued: "110000.0000000", held: "102809.0000000", slug: "dn-ga2vcy" },
  SPX: { issuer: "GCYVGZHMNWII6F3JHBPERKFCRSPS7NOMKOCFXDP2QD62ZE3JKF3465FL", dist: "GB3HM57EIHHIDJNNZX3P6GHEXUE7D7RPLR67GJN2SQTGX4RNJSDYQZEO", issued: "20000.0000000", held: "16462.0000000", slug: "spx-gcyvgz" },
};
const EUR_PER_USD = 0.92; // Frankfurter's form: 1 USD = 0.92 EUR, so EUR/USD = 1/0.92

/** Horizon's /assets record: the units sit in trustlines, as on mainnet. */
const assetRecord = (code, b) => ({ _embedded: { records: [{ asset_code: code, asset_issuer: b.issuer, balances: { authorized: b.issued, authorized_to_maintain_liabilities: "0.0000000", unauthorized: "0.0000000" }, claimable_balances_amount: "0.0000000", liquidity_pools_amount: "0.0000000", contracts_amount: "0.0000000" }] } });
const accountRecord = (code, b, balance = b.held) => ({ id: b.dist, balances: [{ asset_type: "native", balance: "5.0000000" }, { asset_type: "credit_alphanum4", asset_code: code, asset_issuer: b.issuer, balance }] });
const answer = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });

// No real network.
let horizon = (url) => {
  for (const [code, b] of Object.entries(BONDS)) {
    if (url === `${HORIZON}/assets?asset_code=${code}&asset_issuer=${b.issuer}`) return answer(200, assetRecord(code, b));
    if (url === `${HORIZON}/accounts/${b.dist}`) return answer(200, accountRecord(code, b));
  }
  return null;
};
const asked = [];
const realFetch = global.fetch;
let keepAlive;
test.before(() => {
  keepAlive = setInterval(() => {}, 1000);
  global.fetch = async (url, ...rest) => {
    const u = String(url);
    if (u.startsWith("http://127.0.0.1")) return realFetch(url, ...rest);
    asked.push(u);
    const h = horizon(u);
    if (h) return h;
    if (u.includes("frankfurter")) return answer(200, { rates: { EUR: EUR_PER_USD, GBP: 0.79, CHF: 0.88 } });
    return answer(503, {});
  };
});
test.after(() => {
  global.fetch = realFetch;
  clearInterval(keepAlive);
});
const quiet = (fn) => async () => {
  const warn = console.warn;
  console.warn = () => {};
  try { await fn(); } finally { console.warn = warn; }
};

const rpc = require("../lib/soroban-rpc");
rpc.getTokenSupply = async () => NaN;
rpc.simulateContractCall = async () => { throw new Error("no such call"); };
const aggregator = require("../lib/soroswap-aggregator");
aggregator.priceClassicAssetViaSACInUSD = async () => null;
aggregator.priceSorobanTokenInUSD = async () => null;

const { placedAtFaceValue } = require("../lib/face-value");
const catalog = JSON.parse(fs.readFileSync(path.join(__dirname, "../public/rwa-catalog.json"), "utf8"));
const listed = (code) => catalog.categories.flatMap((c) => c.assets.map((a) => ({ ...a, category: c.id }))).filter((a) => a.code === code);

test("DN and SPX are on the RWA tab, under Corporate Bonds, by issuer, at EUR 1,000 face value", () => {
  for (const [code, b] of Object.entries(BONDS)) {
    const found = listed(code);
    assert.equal(found.length, 1, code);
    const a = found[0];
    assert.equal(a.category, "corporate-bonds");
    assert.equal(a.issuer, b.issuer);
    assert.equal(a.contractId, undefined);
    assert.deepEqual(a.faceValue, { amount: 1000, currency: "EUR", distributionAccount: b.dist });
    assert.equal(`${code.toLowerCase()}-${b.issuer.toLowerCase().slice(0, 6)}`, b.slug);
  }
});

test("the face value of the units investors hold: issued minus the distribution account", quiet(async () => {
  const fx = 1 / EUR_PER_USD;
  const dn = await placedAtFaceValue(listed("DN")[0], { horizonUrl: HORIZON, fxUsd: fx });
  assert.equal(dn.units, 7191);
  assert.equal(dn.issued, 110000);
  assert.equal(dn.usd, 7191 * 1000 * fx);
  assert.equal(dn.source, "Horizon: 7,191 of the 110,000 units issued are with investors (the rest sit in the issuer's distribution account) × face value EUR 1,000 × EUR/USD");
  const spx = await placedAtFaceValue(listed("SPX")[0], { horizonUrl: HORIZON, fxUsd: fx });
  assert.equal(spx.units, 3538);
  // Fractions to the stroop.
  const b = { ...BONDS.SPX, issued: "20000.0000001", held: "16462.0000000" };
  const prev = horizon;
  horizon = (url) => (url.includes("/assets?") && url.includes("SPX") ? answer(200, assetRecord("SPX", b)) : prev(url));
  assert.equal((await placedAtFaceValue(listed("SPX")[0], { horizonUrl: HORIZON, fxUsd: fx })).units, 3538.0000001);
  horizon = prev;
}));

test("an account that's gone holds nothing; one that holds none of the bond holds nothing", quiet(async () => {
  const prev = horizon;
  horizon = (url) => (url.endsWith(BONDS.DN.dist) ? answer(404, { status: 404 }) : prev(url));
  assert.equal((await placedAtFaceValue(listed("DN")[0], { horizonUrl: HORIZON, fxUsd: 1 })).units, 110000);
  horizon = (url) => (url.endsWith(BONDS.DN.dist) ? answer(200, { id: BONDS.DN.dist, balances: [{ asset_type: "native", balance: "5.0000000" }] }) : prev(url));
  assert.equal((await placedAtFaceValue(listed("DN")[0], { horizonUrl: HORIZON, fxUsd: 1 })).units, 110000);
  // A look-alike "DN" from another issuer in the same account isn't the bond.
  const fake = { asset_type: "credit_alphanum4", asset_code: "DN", asset_issuer: BONDS.SPX.issuer, balance: "99999.0000000" };
  horizon = (url) => {
    if (!url.endsWith(BONDS.DN.dist)) return prev(url);
    const acc = accountRecord("DN", BONDS.DN);
    acc.balances.splice(1, 0, fake);
    return answer(200, acc);
  };
  assert.equal((await placedAtFaceValue(listed("DN")[0], { horizonUrl: HORIZON, fxUsd: 1 })).units, 7191);
  horizon = prev;
}));

test("anything unread gives no figure, not a wrong one", quiet(async () => {
  const dn = listed("DN")[0];
  const prev = horizon;
  const cases = {
    "Horizon's asset record fails": (url) => (url.includes("/assets?") ? answer(500, {}) : prev(url)),
    "the distribution account fails": (url) => (url.endsWith(BONDS.DN.dist) ? answer(502, {}) : prev(url)),
    "no asset record": (url) => (url.includes("/assets?") ? answer(200, { _embedded: { records: [] } }) : prev(url)),
    "a malformed balance": (url) => (url.endsWith(BONDS.DN.dist) ? answer(200, accountRecord("DN", BONDS.DN, "lots")) : prev(url)),
    "the network throws": (url) => { if (url.includes("/assets?")) throw new Error("socket hang up"); return prev(url); },
  };
  for (const [name, h] of Object.entries(cases)) {
    horizon = h;
    assert.equal(await placedAtFaceValue(dn, { horizonUrl: HORIZON, fxUsd: 1.09 }), null, name);
  }
  horizon = prev;
  assert.equal(await placedAtFaceValue(dn, { horizonUrl: HORIZON, fxUsd: null }), null, "no EUR/USD rate");
  assert.equal(await placedAtFaceValue({ ...dn, faceValue: { ...dn.faceValue, distributionAccount: "nobody" } }, { horizonUrl: HORIZON, fxUsd: 1.09 }), null, "no distribution account");
  assert.equal(await placedAtFaceValue({ ...dn, faceValue: { ...dn.faceValue, amount: 0 } }, { horizonUrl: HORIZON, fxUsd: 1.09 }), null, "no face value");
  // More with the distribution account than issued: nothing with investors, not a negative.
  horizon = (url) => (url.endsWith(BONDS.DN.dist) ? answer(200, accountRecord("DN", BONDS.DN, "120000.0000000")) : prev(url));
  assert.equal((await placedAtFaceValue(dn, { horizonUrl: HORIZON, fxUsd: 1.09 })).units, 0);
  horizon = prev;
}));

test("the RWA stats value DN and SPX at what investors hold, and don't look for a market price", quiet(async () => {
  const fetcher = require("../lib/rwa-yield-fetcher");
  await fetcher.refreshAll(); // the EUR/USD rate
  asked.length = 0;
  const { app } = require("../server.js");
  const server = app.listen(0);
  try {
    const res = await realFetch(`http://127.0.0.1:${server.address().port}/api/v1/rwa-stats`);
    const { stats } = await res.json();
    // 7,191 × EUR 1,000 / 0.92 = $7.82M; 3,538 × EUR 1,000 / 0.92 = $3.85M.
    assert.equal(stats[BONDS.DN.slug].marketCap, "$7.8M");
    assert.equal(stats[BONDS.SPX.slug].marketCap, "$3.8M");
    assert.equal(stats[BONDS.DN.slug].supplyTokens, 7191);
    assert.match(stats[BONDS.SPX.slug].tvlSource, /^Horizon: 3,538 of the 20,000 units issued are with investors/);
    assert.match(stats[BONDS.DN.slug].marketCapAsOf, /^\d{4}-\d{2}-\d{2}$/);
    // Each bond's asset record read once: the market-price path skipped it.
    for (const [code, b] of Object.entries(BONDS)) {
      assert.equal(asked.filter((u) => u === `${HORIZON}/assets?asset_code=${code}&asset_issuer=${b.issuer}`).length, 1, code);
    }
  } finally {
    server.close();
  }
}));
