// A Templar loan's card shows its borrow rate.
//
// Templar's API gives each loan the market's current borrow rate (the field is
// `apy`, documented as "Current borrow APR"), and the adapter has passed it
// on as borrow.apy since #160, but the wallet page's card for a loan read only
// the supply fields: "Yield Earned —" and "APY —". A $1.19M USDC loan at
// 7.96% showed no rate at all. It's now borrow.apr, shown as "Borrow APR",
// as the DeFi tab and Templar's docs call it.

require("./helpers");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

// ── The card ────────────────────────────────────────────────────────────────

// The page's own code for a vault card's details, run as it is: the branch of
// the DeFi card renderer for pos.type === "vault".
const page = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
const START = '} else if (pos.type === "vault") {';
const END = '} else if (pos.type === "locked") {';
const body = page.slice(page.indexOf(START) + START.length, page.indexOf(END, page.indexOf(START)));
assert.ok(body.length > 200 && body.includes("defi-detail-item"), "found the vault card's code");
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const fmt = (n, d = 2) => Number(n).toFixed(d);
const card = new Function("pos", "fmt", "escapeHtml", `let html = "";\n${body}\nreturn html;`);
const cells = (html) => [...html.matchAll(/defi-detail-label">([^<]*)<\/div>\s*<div class="defi-detail-value"[^>]*>([^<]*)</g)]
  .map((m) => [m[1], m[2].trim()]);

const loan = (apr) => ({
  protocol: "templar", type: "vault", subtype: "borrow",
  deposited: { amount: "19000000.00", asset: "XLM" },
  borrow: { amount: "1186955.00", asset: "USDC", valueUSD: 1186955, apr },
  yield: { accrued: null, asset: "USDC", apy: null },
});

test("a loan's card: collateral, the debt, and the borrow APR; nothing about yield", () => {
  assert.deepEqual(cells(card(loan(7.9626), fmt, escapeHtml)), [
    ["Collateral", "19000000.00 XLM"],
    ["Borrowed", "1186955.00 USDC"],
    ["Borrow APR", "7.96%"],
  ]);
  assert.match(card(loan(7.9626), fmt, escapeHtml), /title="The market's current borrow rate, a yearly rate before compounding\./);
});

test("a loan with no rate from Templar shows —, and a 0% market shows 0.00%", () => {
  assert.deepEqual(cells(card(loan(null), fmt, escapeHtml)).at(-1), ["Borrow APR", "—"]);
  assert.deepEqual(cells(card(loan(0), fmt, escapeHtml)).at(-1), ["Borrow APR", "0.00%"]);
});

test("a supply's card is unchanged: deposited, yield earned, APY", () => {
  const supply = {
    protocol: "templar", type: "vault", subtype: "supply",
    deposited: { amount: "1500000.00", asset: "USDC" },
    yield: { accrued: "64482.22", asset: "USDC", apy: 4.45 },
  };
  assert.deepEqual(cells(card(supply, fmt, escapeHtml)), [
    ["Deposited", "1500000.00 USDC"],
    ["Yield Earned", "64482.22 USDC"],
    ["APY", "4.45%"],
  ]);
  // An Upshift or Sentora vault (no yield figure, no APY) as before.
  const upshift = { protocol: "upshift", type: "vault", deposited: { amount: "10.00", asset: "USDC" }, yield: { accrued: null, asset: "USDC", apy: null } };
  assert.deepEqual(cells(card(upshift, fmt, escapeHtml)), [["Deposited", "10.00 USDC"], ["Yield Earned", "—"], ["APY", "—"]]);
});

// ── The adapter ─────────────────────────────────────────────────────────────

test("the adapter passes Templar's borrow rate on as borrow.apr, a percent, and none when Templar sends none", async (t) => {
  const templar = require("../lib/adapters/templar");
  const XLM = "stellar:CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA";
  const USDC = "stellar:CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";
  const ME = "GBZ6ERCS6ZJE6C46MNB4245JBGRT4VUXGYOEOHRX5S5CDPX23LXKKIUV";
  const base = {
    marketId: "ixlm-ixlmusdc-1.v1.tmplr.near", assetId: USDC, balance: "0", balanceUsd: 0, fees: "0",
    interestAccrued: "0", interestAccruedUsd: 0, collateralAssetId: XLM, collateralInFlight: "0",
    collateral: "100000000000", collateralUsd: 2500, debt: "12060000000", debtUsd: 1206,
    timestamp: 1796100000, pendingInterest: "0", lastFinalizedSnapshotEnd: 1796100000000,
  };
  let borrowPositions;
  t.mock.method(globalThis, "fetch", async (url) => {
    const u = String(url);
    const json = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
    if (u.includes("/positions")) return json({ data: { supplyPositions: [], borrowPositions, unavailable: [] } });
    if (u.includes("/assets")) return json({ data: [{ assetId: XLM, symbol: "XLM", decimals: 7 }, { assetId: USDC, symbol: "USDC", decimals: 7 }] });
    if (u.includes("/markets")) return json({ data: [{ marketId: base.marketId, name: "XLM/USDC" }] });
    return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
  });
  const ctx = { xlmPrice: { usd: 0.25 } };

  templar._resetForTests?.();
  borrowPositions = [{ ...base, apy: 0.07962563 }];
  let [p] = await templar.getPositions(ME, ctx);
  assert.equal(p.subtype, "borrow");
  assert.ok(Math.abs(p.borrow.apr - 7.962563) < 1e-9, String(p.borrow.apr));
  assert.equal(p.borrow.apy, undefined);
  assert.equal(p.yield.apy, null);

  templar._resetForTests?.();
  borrowPositions = [{ ...base, apy: undefined }];
  [p] = await templar.getPositions(ME, ctx);
  assert.equal(p.borrow.apr, null);
});
