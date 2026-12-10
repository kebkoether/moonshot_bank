// Tradable's private credit direct deals on the RWA tab, as one combined row
// (PCDEALS) whose page lists each deal.
//
// Tradable's deal registry (CC7CVK...ZWYW) lists every deal token: on
// 2026-12-10, 29 of them. 28 are "Private Credit Direct Deal..." tokens, 26 of
// them funded, $758.28M at their NAVs (1.00 each); the 29th is VALTS, a fund
// with a row of its own. Each token keeps its Config, Nav and TotalSupply in
// its instance storage, read in one getLedgerEntries request. The deals'
// titles and target IRRs are in JSON files on Tradable's IPFS gateway.
//
// The fakes below use five of those deals as they were that day, plus an
// unfunded one and VALTS.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { xdr, Address, nativeToScVal } = require("@stellar/stellar-sdk");

const REGISTRY = "CC7CVKHDNLYOFWFKDELW5CURYVM5TB2AF4LUVZHJMOMHEPWKGFGBMWYW";
const SLUG = "pcdeals-cc7cvk";
const IPFS = "https://ipfs.tradable.xyz/ipfs/";

// contract, token name, symbol, supply (7 decimals), NAV value (7 decimals), metadata
const DEALS = [
  ["CCKXPBTQ7NIF4ZNTZR7VG3NMCRIGUSQ6POWR5725PBE6OBAZRBWN5C4L", "Private Credit Direct Deal0548041", "PC054", 1211394000000000n, 10000000n, `${IPFS}QmX9anPh6XT4vPJ4kWhaAvnCgVQXvWdQUXkk1ZekR8n5ck`],
  ["CAEZVGE4HOFFP6B7AA4OGTT4WJG45QAIXVXSVEI3PMWEAXWBUYBRV7DD", "Private Credit Direct Deal0000006", "PC000", 750000000000000n, 10000000n, `${IPFS}QmOpCoNote`],
  ["CDRN4USAX3POPMRELDV2527PVIZL2IGCDLHE2T7MBI5TWO6AHDIR36EI", "Private Credit Direct Deal0000564", "PC000", 650000000000000n, 10000000n, "https://example.com/default-metadata"],
  ["CAXXRR62LV5DFAWUJOAPG7SENUXWTLZM3G3YBPLWHGFEJP7J6PPVC3K2", "Private Credit Direct Deal904604549", "PC904", 259400000000000n, 10000000n, `${IPFS}QmEngineering`],
  ["CCAOTG4TATUWKAB2YDIFWT2Y36VDWVVS3BJMZ5Z7MVXJJOCNTJO3KJ6M", "Private Credit Direct Deal0000067", "PC000", 3278060000000n, 10000000n, `${IPFS}QmLitFi`],
  ["CASDV5U5YOAQDEF4K6PRHQB5CDRCJJSPAGOLWPXAKQHW6O6ET5XRJPGX", "Private Credit Direct Deal0000464", "PC000", 0n, 10000000n, `${IPFS}QmProjectL`],
  ["CBTSHAETJF2SRWWIT6APRRCO6VTH6MEQLALJYECSYLFFNMNKZAL2LBP5", "VALTS", "VALTS", 199487440705490n, 10051520n, `${IPFS}QmR53hrVmsp9Gn5HRrTCHLfwWFUZpaiEALmMogG5pbJYQv`],
];
const META = {
  [`${IPFS}QmX9anPh6XT4vPJ4kWhaAvnCgVQXvWdQUXkk1ZekR8n5ck`]: { anonymized_title: "Mexico Consumer Finance Lender", min_target_irr: "12.0" },
  [`${IPFS}QmOpCoNote`]: { anonymized_title: "OpCo Note", min_target_irr: "11.0" },
  [`${IPFS}QmEngineering`]: { anonymized_title: "Engineering & Infrastructure Services, Senior Secured Credit Facility ", min_target_irr: "13.0" },
  [`${IPFS}QmLitFi`]: { anonymized_title: "Litigation Finance - JV Facility Sidecar Pre-Settlement", min_target_irr: "12.0" },
  [`${IPFS}QmProjectL`]: { anonymized_title: "Project L", min_target_irr: "9.5" },
};

const sym = (s) => xdr.ScVal.scvSymbol(s);
const entryOf = (k, v) => new xdr.ScMapEntry({ key: sym(k), val: v });
/** A deal token's instance storage entry, as getLedgerEntries gives it (stellar-sdk 17's shape). */
function instanceEntry([, name, symbol, supply, navValue, uri], { nav = true, navDecimals = 7 } = {}) {
  const storage = [
    { key: xdr.ScVal.scvVec([sym("Config")]), val: xdr.ScVal.scvMap([
      entryOf("decimals", nativeToScVal(7, { type: "u32" })),
      entryOf("metadata_uri", nativeToScVal(uri, { type: "string" })),
      entryOf("token_name", nativeToScVal(name, { type: "string" })),
      entryOf("token_symbol", nativeToScVal(symbol, { type: "string" })),
    ]) },
    { key: xdr.ScVal.scvVec([sym("Role"), nativeToScVal(1, { type: "u32" }), new Address(REGISTRY).toScVal()]), val: xdr.ScVal.scvBool(true) },
    { key: xdr.ScVal.scvVec([sym("TotalSupply")]), val: nativeToScVal(supply, { type: "i128" }) },
  ];
  if (nav) {
    storage.push({ key: xdr.ScVal.scvVec([sym("Nav")]), val: xdr.ScVal.scvMap([
      entryOf("decimals", nativeToScVal(navDecimals, { type: "u32" })),
      entryOf("timestamp", nativeToScVal(1793990047n, { type: "u64" })),
      entryOf("value", nativeToScVal(navValue, { type: "i128" })),
    ]) });
  }
  return { val: { contractData: { val: { instance: { storage } } } } };
}

// No real network. The fakes go in before anything requires the fetcher.
const rpc = require("../lib/soroban-rpc");
const safeFetch = require("../lib/safe-fetch");
const deals = require("../lib/tradable-deals");
// The registry's order isn't by size.
const ORDER = [3, 6, 0, 5, 4, 2, 1];
let registry = () => ORDER.map((i) => DEALS[i][0]);
let instance = (d) => instanceEntry(d);
let metaAnswer = (uri) => ({ ok: true, status: 200, json: async () => META[uri] });
const fetched = [];
rpc.simulateContractCall = async (contractId, method) => {
  if (contractId !== REGISTRY || method !== "list") throw new Error("no such call");
  return xdr.ScVal.scvVec(registry().map((id) => (id.startsWith("C") && id.length === 56 ? new Address(id).toScVal() : nativeToScVal(id, { type: "string" }))));
};
rpc.getLedgerEntries = async (keys) => {
  const out = new Map();
  for (const d of DEALS) {
    const k = deals.instanceKey(d[0]).toXDR("base64");
    if (keys.some((key) => key.toXDR("base64") === k)) {
      const e = instance(d);
      if (e) out.set(k, e);
    }
  }
  return out;
};
rpc.getTokenSupply = async () => NaN;
const aggregator = require("../lib/soroswap-aggregator");
aggregator.priceClassicAssetViaSACInUSD = async () => null;
aggregator.priceSorobanTokenInUSD = async () => null;
safeFetch.publicFetch = async (uri) => {
  fetched.push(uri);
  return metaAnswer(uri);
};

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
const quiet = (fn) => async () => {
  const warn = console.warn;
  console.warn = () => {};
  try { await fn(); } finally { console.warn = warn; }
};

test("PCDEALS is on the RWA tab, first in Private Credit, by Tradable's deal registry", () => {
  const catalog = JSON.parse(fs.readFileSync(path.join(__dirname, "../public/rwa-catalog.json"), "utf8"));
  const pc = catalog.categories.find((c) => c.id === "private-credit");
  const a = pc.assets[0];
  assert.equal(a.code, "PCDEALS");
  assert.equal(a.contractId, REGISTRY);
  assert.equal(a.issuer, undefined);
  assert.equal(a.addressLabel, "Deal Registry Contract");
  assert.equal(a.issuerName, "Tradable");
  assert.equal(`${a.code.toLowerCase()}-${a.contractId.toLowerCase().slice(0, 6)}`, SLUG);
  assert.equal(catalog.categories.flatMap((c) => c.assets).filter((x) => x.code === "PCDEALS").length, 1);
});

test("a deal that can't be read gives no total, not a short one", quiet(async () => {
  deals._resetForTests();
  // A deal's storage missing.
  instance = (d) => (d[2] === "PC904" ? null : instanceEntry(d));
  await assert.rejects(deals.readDirectDeals(), /CAXXRR.*no contract instance/);
  // A funded deal with no NAV.
  instance = (d) => instanceEntry(d, { nav: d[2] !== "PC904" });
  await assert.rejects(deals.readDirectDeals(), /CAXXRR.*NAV/);
  // A NAV at the wrong scale, either way: 18 decimals (1e-11) or 0 (1e7).
  for (const navDecimals of [18, 0]) {
    instance = (d) => instanceEntry(d, { navDecimals: d[2] === "PC904" ? navDecimals : 7 });
    await assert.rejects(deals.readDirectDeals(), /CAXXRR.*isn't believable/, `NAV at ${navDecimals} decimals`);
  }
  // The registry answering something other than contracts.
  instance = (d) => instanceEntry(d);
  registry = () => ["not a contract"];
  await assert.rejects(deals.readDirectDeals(), /list\(\) isn't a list of contracts/);
  registry = () => ORDER.map((i) => DEALS[i][0]);
  // A written-down deal still counts, at its NAV.
  instance = (d) => (d[2] === "PC904" ? instanceEntry([...d.slice(0, 4), 5000000n, d[5]]) : instanceEntry(d));
  const { deals: list } = await deals.readDirectDeals();
  assert.equal(list.find((x) => x.symbol === "PC904").usd, 25940000 * 0.5);
  instance = (d) => instanceEntry(d);
}));

test("every funded direct deal, biggest first, with its title and target IRR; VALTS and empty deals left out", quiet(async () => {
  deals._resetForTests();
  fetched.length = 0;
  const { deals: list, totalUsd } = await deals.readDirectDeals();
  assert.deepEqual(list.map((d) => [d.deal, d.symbol, d.units, d.usd, d.title, d.targetIrr]), [
    ["0548041", "PC054", 121139400, 121139400, "Mexico Consumer Finance Lender", 12],
    ["0000006", "PC000", 75000000, 75000000, "OpCo Note", 11],
    ["0000564", "PC000", 65000000, 65000000, null, null],
    ["904604549", "PC904", 25940000, 25940000, "Engineering & Infrastructure Services, Senior Secured Credit Facility", 13],
    ["0000067", "PC000", 327806, 327806, "Litigation Finance - JV Facility Sidecar Pre-Settlement", 12],
  ]);
  assert.equal(totalUsd, 121139400 + 75000000 + 65000000 + 25940000 + 327806);
  assert.equal(list[0].contractId, DEALS[0][0]);
  assert.equal(list[0].nav, 1);
  assert.equal(list[0].navDate, "2026-11-06");
  // Only Tradable's IPFS gateway is asked, once a file: never the placeholder.
  assert.deepEqual(fetched.sort(), [DEALS[0][5], DEALS[1][5], DEALS[3][5], DEALS[4][5]].sort());
  await deals.readDirectDeals();
  assert.equal(fetched.length, 4, "IPFS files are kept");
}));

test("a metadata file that can't be read leaves the deal counted, untitled, and is tried again", quiet(async () => {
  deals._resetForTests();
  fetched.length = 0;
  metaAnswer = (uri) => (uri.endsWith("QmOpCoNote") ? { ok: false, status: 504, json: async () => ({}) } : uri.endsWith("QmLitFi") ? Promise.reject(new Error("timed out")) : { ok: true, status: 200, json: async () => META[uri] });
  const first = await deals.readDirectDeals();
  assert.equal(first.deals.find((d) => d.symbol === "PC000" && d.deal === "0000006").title, null);
  assert.equal(first.deals.find((d) => d.deal === "0000067").title, null);
  assert.equal(first.deals.length, 5);
  metaAnswer = (uri) => ({ ok: true, status: 200, json: async () => META[uri] });
  const again = await deals.readDirectDeals();
  assert.equal(again.deals.find((d) => d.deal === "0000006").title, "OpCo Note");
  // Junk in a file: no title, no rate.
  deals._resetForTests();
  metaAnswer = () => ({ ok: true, status: 200, json: async () => ({ anonymized_title: 42, min_target_irr: "lots" }) });
  const junk = await deals.readDirectDeals();
  assert.deepEqual([junk.deals[0].title, junk.deals[0].targetIrr], [null, null]);
  // A metadata address off Tradable's gateway isn't fetched.
  deals._resetForTests();
  fetched.length = 0;
  const off = ["http://ipfs.tradable.xyz/ipfs/QmX", "https://ipfs.tradable.xyz.evil.example/ipfs/QmX", "https://ipfs.tradable.xyz/ipfs/../admin", "https://127.0.0.1/ipfs/QmX"];
  for (const uri of off) {
    instance = (d) => instanceEntry(d[2] === "PC054" ? [...d.slice(0, 5), uri] : d);
    await deals.readDirectDeals();
  }
  assert.ok(fetched.every((u) => u.startsWith(IPFS) && !u.includes("..")), fetched.join(" "));
  instance = (d) => instanceEntry(d);
  metaAnswer = (uri) => ({ ok: true, status: 200, json: async () => META[uri] });
  deals._resetForTests();
}));

test("the RWA stats give PCDEALS the total and the deals it sums", quiet(async () => {
  const fetcher = require("../lib/rwa-yield-fetcher");
  await fetcher.refreshAll();
  const got = fetcher.getFreshYield(SLUG);
  assert.equal(got.tvl, "$287.4M");
  assert.equal(got.tvlSource, "Tradable's deal registry: 5 deals, each one's tokens × the NAV in its contract");
  assert.equal(got.deals.length, 5);
  assert.deepEqual(got.deals.map((d) => d.value), ["$121.1M", "$75.0M", "$65.0M", "$25.9M", "$327.8K"]);
  const { app } = require("../server.js");
  const server = app.listen(0);
  try {
    const res = await realFetch(`http://127.0.0.1:${server.address().port}/api/v1/rwa-stats`);
    const { stats } = await res.json();
    assert.equal(stats[SLUG].marketCap, "$287.4M");
    assert.equal(stats[SLUG].tvlSource, got.tvlSource);
    assert.deepEqual(stats[SLUG].deals.map((d) => d.title), got.deals.map((d) => d.title));
    // Other rows don't carry a list.
    assert.equal(Object.entries(stats).filter(([, s]) => s.deals).length, 1);
  } finally {
    server.close();
  }
}));

// ── The asset page ─────────────────────────────────────────────────────────

const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
function lift(name) {
  const at = html.indexOf(`function ${name}(`);
  assert.ok(at > 0, `the page has ${name}`);
  const start = html.lastIndexOf("\n", at) + 1;
  const src = html.slice(start);
  return src.slice(0, src.indexOf("\n    }\n") + 6);
}
const renderRwaDeals = new Function(`
  const window = { location: { origin: "https://stellarscope.xyz" } };
  ${lift("escapeHtml")}
  ${lift("safeUrl")}
  ${lift("renderRwaDeals")}
  return renderRwaDeals;
`)();

test("the page lists the deals: title linked to its contract, value, target IRR; text from the metadata escaped", () => {
  const out = renderRwaDeals([
    { contractId: DEALS[0][0], deal: "0548041", title: "Mexico Consumer Finance Lender", value: "$121.1M", targetIrr: 12 },
    { contractId: DEALS[2][0], deal: "0000564", title: null, value: "$65.0M", targetIrr: null },
    { contractId: "javascript:alert(1)", deal: "1", title: '<img src=x onerror="alert(1)">', value: "<b>$1</b>", targetIrr: 17.185 },
  ]);
  assert.match(out, /Deals \(3\)/);
  assert.match(out, new RegExp(`<a href="https://stellar.expert/explorer/public/contract/${DEALS[0][0]}" target="_blank" rel="noopener">Mexico Consumer Finance Lender</a>`));
  assert.match(out, /<div class="rwa-deal-value">\$121\.1M<\/div>\s*<div class="rwa-deal-irr">12\.0%<\/div>/);
  assert.match(out, /Deal 0000564 \(no title published\)<\/a>[\s\S]*?\$65\.0M<\/div>\s*<div class="rwa-deal-irr">—<\/div>/);
  assert.match(out, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
  assert.match(out, /&lt;b&gt;\$1&lt;\/b&gt;/);
  assert.match(out, /17\.2%/);
  assert.ok(!/javascript:/.test(out), "no link from a bad contract id");
  assert.ok(!/<img/.test(out));
  assert.equal(renderRwaDeals(null), "");
  assert.equal(renderRwaDeals([]), "");
});

test("the asset page shows the list, and the registry under its own label", () => {
  assert.match(html, /deals: Array\.isArray\(s\.deals\) \? s\.deals : null,/);
  assert.match(html, /html \+= renderRwaDeals\(a\.deals\);\n\s*html \+= renderTrustAttrs\(a\.trust\);/);
  assert.match(html, /\$\{escapeHtml\(a\.addressLabel \|\| \(isSoroban \? "Contract Address" : "Issuer Address"\)\)\}/);
});
