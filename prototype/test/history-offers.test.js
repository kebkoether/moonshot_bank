// Offers in the Transactions tab: each row says what it gives, what it wants,
// how much and at what price, with the assets.
//
// The history route sent the offer's fields for sell offers only. A buy offer
// (or a passive sell offer) came with none, and its row read "→" and "@": on
// mainnet, a trader's "buy 331,754.71 XFF at 0.1 XLM" showed as exactly that.
// A sell offer's row gave numbers without assets ("84370.5090000 @
// 0.0225900"), and a cancelled one read "0.0000000 @ 1.0000000".

const { request } = require("./helpers");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { Keypair } = require("@stellar/stellar-sdk");

const { app, __setTestDeps } = require("../server.js");

const ME = Keypair.random().publicKey();
const ISSUER = Keypair.random().publicKey();
let ops;
function op(fields) {
  const id = String(1_000_000 - ops.length);
  ops.push({ id, paging_token: id, created_at: "2026-12-02T00:00:00Z", transaction_hash: "ab".repeat(32), source_account: ME, ...fields });
}
__setTestDeps({
  getHorizon: () => ({
    operations: () => ({
      forAccount: () => {
        const q = { cursor: null, limit: 10 };
        const b = {
          order: () => b, limit: (x) => { q.limit = x; return b; }, cursor: (c) => { q.cursor = c; return b; },
          call: async () => {
            const start = q.cursor ? ops.findIndex((o) => o.paging_token === q.cursor) + 1 : 0;
            return { records: ops.slice(start, start + q.limit) };
          },
        };
        return b;
      },
    }),
  }),
});
test.beforeEach(() => { ops = []; });

// Horizon's fields, as on mainnet.
const asset = (side, code) => (code
  ? { [`${side}_asset_type`]: "credit_alphanum4", [`${side}_asset_code`]: code, [`${side}_asset_issuer`]: ISSUER }
  : { [`${side}_asset_type`]: "native" });

test("the route sends a buy offer's and a passive sell offer's fields, as a sell offer's", async () => {
  op({ type: "manage_sell_offer", offer_id: "1786930001", amount: "84370.5090000", price: "0.0225900", ...asset("selling", "VELO"), ...asset("buying") });
  op({ type: "manage_buy_offer", offer_id: "0", amount: "331754.7100000", price: "0.1000000", ...asset("selling"), ...asset("buying", "XFF") });
  op({ type: "create_passive_sell_offer", amount: "10.0000000", price: "1.0100000", ...asset("selling", "USDC"), ...asset("buying", "EURC") });
  op({ type: "manage_sell_offer", offer_id: "1786930002", amount: "0.0000000", price: "1.0000000", ...asset("selling"), ...asset("buying", "FAKE") });
  const res = await request(app, "GET", `/api/v1/account/${ME}/history?limit=30`);
  assert.equal(res.status, 200, res.raw);
  const pick = (x) => ({ type: x.type, offerId: x.offerId, amount: x.amount, price: x.price, sellingAsset: x.sellingAsset, buyingAsset: x.buyingAsset });
  assert.deepEqual(res.body.history.map(pick), [
    { type: "manage_sell_offer", offerId: "1786930001", amount: "84370.5090000", price: "0.0225900", sellingAsset: "VELO", buyingAsset: "XLM" },
    { type: "manage_buy_offer", offerId: "0", amount: "331754.7100000", price: "0.1000000", sellingAsset: "XLM", buyingAsset: "XFF" },
    { type: "create_passive_sell_offer", offerId: null, amount: "10.0000000", price: "1.0100000", sellingAsset: "USDC", buyingAsset: "EURC" },
    { type: "manage_sell_offer", offerId: "1786930002", amount: "0.0000000", price: "1.0000000", sellingAsset: "XLM", buyingAsset: "FAKE" },
  ]);
});

// ── The page ────────────────────────────────────────────────────────────────

const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");

test("an offer's row: given → wanted, and the amount at its price with both assets; a cancelled one says so", () => {
  const at = html.indexOf("function offerText(tx) {");
  assert.ok(at > 0, "the page has offerText");
  const src = html.slice(at);
  const fnSrc = src.slice(0, src.indexOf("\n    }\n") + 6);
  const escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const offerText = new Function("escapeHtml", `${fnSrc}\nreturn offerText;`)(escapeHtml);

  assert.deepEqual(offerText({ type: "manage_sell_offer", offerId: "1", amount: "84370.5090000", price: "0.0225900", sellingAsset: "VELO", buyingAsset: "XLM" }),
    { details: "VELO → XLM", amount: "84370.5090000 VELO @ 0.0225900 XLM" });
  // A buy offer's amount is of what it buys, priced in what it sells.
  assert.deepEqual(offerText({ type: "manage_buy_offer", offerId: "0", amount: "331754.7100000", price: "0.1000000", sellingAsset: "XLM", buyingAsset: "XFF" }),
    { details: "XLM → XFF", amount: "331754.7100000 XFF @ 0.1000000 XLM" });
  assert.deepEqual(offerText({ type: "create_passive_sell_offer", offerId: null, amount: "10.0000000", price: "1.0100000", sellingAsset: "USDC", buyingAsset: "EURC" }),
    { details: "USDC → EURC", amount: "10.0000000 USDC @ 1.0100000 EURC" });
  // Amount 0 on an existing offer cancels it.
  assert.deepEqual(offerText({ type: "manage_sell_offer", offerId: "1786930002", amount: "0.0000000", price: "1.0000000", sellingAsset: "XLM", buyingAsset: "FAKE" }),
    { details: "XLM → FAKE", amount: "Cancelled" });
  assert.equal(offerText({ type: "manage_buy_offer", offerId: "0", amount: "0.0000000", price: "1" }).amount, "");
  // A record with no assets (an older server) reads as XLM, and text is escaped.
  assert.equal(offerText({ type: "manage_sell_offer", offerId: "1", amount: "1", price: "2" }).details, "XLM → XLM");
  assert.equal(offerText({ type: "manage_sell_offer", offerId: "1", amount: "1", price: "2", sellingAsset: "<b>", buyingAsset: "XLM" }).details, "&lt;b&gt; → XLM");
});

test("the rows use it, and a passive sell offer has an offer's badge", () => {
  assert.match(html, /\} else if \(tx\.type === "manage_sell_offer" \|\| tx\.type === "manage_buy_offer" \|\| tx\.type === "create_passive_sell_offer"\) \{\n\s+\(\{ details, amount \} = offerText\(tx\)\);/);
  assert.match(html, /"manage_buy_offer", "create_passive_sell_offer", "path_payment_strict_receive"/);
  assert.match(html, /\.tx-type\.manage_buy_offer, \.tx-type\.create_passive_sell_offer \{/);
});
