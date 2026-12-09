// Spiko's other share classes on Stellar, on the RWA tab: Spiko Pound
// (gbpSAFO) and Spiko Swiss Franc (chfSAFO), the GBP and CHF classes of the
// same fund as SAFO and eurSAFO; and Spiko's Digital Assets Cash and Carry
// Fund, USD (SPKCC) and EUR hedged (eurSPKCC).
//
// Spiko's own list of share classes (GET /share-classes) gives each one's
// Stellar contract; on 2026-12-09 these four held, on Stellar:
// gbpSAFO 26,078,523.03, chfSAFO 5,110,992.23, SPKCC 375,776.13 and
// eurSPKCC 6,532,466.08 shares. Each is valued like the Spiko classes
// already listed: Stellar supply × Spiko's NAV × the NAV currency's USD rate.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const CLASSES = {
  gbpSAFO: { contract: "CAGYRRKPFSWKM6SJOE4QAAVYMOSHMDS5WOQ4T5A2E6XNCU7LZZKUNQKP", supply: 26078523.02797, nav: "1.030906", currency: "GBP", weekly: "0.0444", monthly: "0.0444" },
  chfSAFO: { contract: "CAJD2IBSP7VO2VYJQUYJSOGPJINTUYV7MQITINXVPTIH3CCLCUENNMW4", supply: 5110992.23133, nav: "1.000484", currency: "CHF", weekly: "0.0024", monthly: "0.0024" },
  SPKCC: { contract: "CDS2GCAQTNQINSCJUJIVBJXILKBWP5PU7LOBGHMP3X47QCQBFKPMTCNT", supply: 375776.13148, nav: "1.03214", currency: "USD", weekly: "0.0287", monthly: "0.031" },
  eurSPKCC: { contract: "CDWOB6T7SVSMMQN5V3P2OPTBAXOP7DAZHGVW3PYTZIKHVFKN6TBSXR6A", supply: 6532466.08229, nav: "1.003474", currency: "EUR", weekly: "0.0121", monthly: "0.0146" },
};
// Units of each currency per USD (Frankfurter's form).
let RATES = { EUR: 0.92, GBP: 0.79, CHF: 0.88 };
const slugOf = (code, contract) => `${code.toLowerCase()}-${contract.toLowerCase().slice(0, 6)}`;

// No real network. The fetcher takes getTokenSupply at require time.
const rpc = require("../lib/soroban-rpc");
rpc.getTokenSupply = async (contractId, decimals) => {
  const c = Object.values(CLASSES).find((x) => x.contract === contractId);
  return c && decimals === 5 ? c.supply : NaN;
};
const asked = [];
const realFetch = global.fetch;
global.fetch = async (url) => {
  const u = String(url);
  asked.push(u);
  const m = /public-api\.spiko\.io\/v0\/share-classes\/([^/]+)\/(totals|yield)$/.exec(u);
  if (m && CLASSES[m[1]]) {
    const c = CLASSES[m[1]];
    const body = m[2] === "totals"
      ? { netAssetValue: { amount: { value: c.nav, currency: c.currency } } }
      : { weeklyYield: c.weekly, monthlyYield: c.monthly, updatedAt: "2026-12-08T00:00:00.000Z" };
    return { ok: true, status: 200, json: async () => body };
  }
  if (u.includes("frankfurter")) return { ok: true, status: 200, json: async () => ({ rates: RATES }) };
  return { ok: false, status: 503, json: async () => ({}), text: async () => "" };
};
test.after(() => { global.fetch = realFetch; });

const fetcher = require("../lib/rwa-yield-fetcher");

test("the four are on the RWA tab, by contract: Pound and Swiss Franc with SAFO, the Cash & Carry classes in their own category", () => {
  const catalog = JSON.parse(fs.readFileSync(path.join(__dirname, "../public/rwa-catalog.json"), "utf8"));
  const where = {};
  for (const cat of catalog.categories) {
    for (const a of cat.assets) {
      if (CLASSES[a.code]) {
        assert.equal(a.contractId, CLASSES[a.code].contract, a.code);
        assert.equal(a.issuerName, "Spiko");
        assert.equal(a.issuer, undefined);
        where[a.code] = cat.id;
      }
    }
  }
  assert.deepEqual(where, { gbpSAFO: "intl-treasuries", chfSAFO: "intl-treasuries", SPKCC: "cash-and-carry", eurSPKCC: "cash-and-carry" });
  const intl = catalog.categories.find((c) => c.id === "intl-treasuries").assets.map((a) => a.code);
  assert.ok(intl.includes("SAFO") && intl.includes("eurSAFO"), "next to the same fund's other classes");
});

test("each is valued at Stellar supply × Spiko's NAV × its currency's USD rate, with Spiko's yields", async () => {
  await fetcher.refreshAll();
  const got = (code) => fetcher.getFreshYield(slugOf(code, CLASSES[code].contract));
  // 26,078,523.03 × 1.030906 / 0.79 = 34.03M
  assert.deepEqual(
    (({ tvl, supplyTokens, tvlSource, yield7d, yield30d }) => ({ tvl, supplyTokens, tvlSource, yield7d, yield30d }))(got("gbpSAFO")),
    { tvl: "$34.0M", supplyTokens: 26078523.02797, tvlSource: "Spiko (Stellar supply × NAV × GBP/USD)", yield7d: "4.44%", yield30d: "4.44%" },
  );
  // 5,110,992.23 × 1.000484 / 0.88 = 5.81M: Swiss francs need CHF/USD, which the fetcher now reads.
  assert.equal(got("chfSAFO").tvl, "$5.8M");
  assert.equal(got("chfSAFO").tvlSource, "Spiko (Stellar supply × NAV × CHF/USD)");
  // 375,776.13 × 1.03214 = 387.9K, in dollars already.
  assert.equal(got("SPKCC").tvl, "$387.9K");
  assert.equal(got("SPKCC").tvlSource, "Spiko (Stellar supply × NAV)");
  assert.equal(got("SPKCC").yield30d, "3.10%");
  // 6,532,466.08 × 1.003474 / 0.92 = 7.13M
  assert.equal(got("eurSPKCC").tvl, "$7.1M");
  assert.equal(got("eurSPKCC").yield7d, "1.21%");
  for (const code of Object.keys(CLASSES)) {
    assert.ok(asked.includes(`https://public-api.spiko.io/v0/share-classes/${code}/totals`), `${code}: Spiko's own symbol`);
  }
  assert.ok(asked.some((u) => u.includes("frankfurter") && /symbols=[^&]*CHF/.test(u)), "CHF/USD asked for");
});

test("no CHF/USD rate, no market cap for the Swiss franc class (not a wrong one); its yield still shows", async () => {
  RATES = { EUR: 0.92, GBP: 0.79 };
  // A fresh copy of the fetcher, so no rate is left over from the test above.
  delete require.cache[require.resolve("../lib/rwa-yield-fetcher")];
  const fresh = require("../lib/rwa-yield-fetcher");
  await fresh.refreshAll();
  const chf = fresh.getFreshYield(slugOf("chfSAFO", CLASSES.chfSAFO.contract));
  assert.equal(chf.tvl, undefined);
  assert.equal(chf.yield7d, "0.24%");
  assert.equal(fresh.getFreshYield(slugOf("gbpSAFO", CLASSES.gbpSAFO.contract)).tvl, "$34.0M");
});
