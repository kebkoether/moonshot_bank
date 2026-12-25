// The wallet page's "Available" XLM is what a payment can send.
//
// The account route counted the minimum balance as 2 XLM + 0.5 per entry,
// where the network counts 2 × 0.5 XLM + 0.5 per entry: every wallet's
// available XLM was 1 XLM too low. It also left out XLM in open DEX offers,
// which can't be sent either: a wallet with 12,000 XLM on offer showed those
// 12,000 as available.

require("./helpers");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { xlmAvailable, BASE_RESERVE_STROOPS, _toStroops, _fromStroops } = require("../lib/xlm-available");

const acct = (subentry_count, num_sponsoring = 0, num_sponsored = 0) => ({ subentry_count, num_sponsoring, num_sponsored });
const xlm = (balance, selling_liabilities = "0.0000000", buying_liabilities = "0.0000000") =>
  ({ asset_type: "native", balance, selling_liabilities, buying_liabilities });

test("an account with no subentries keeps 1 XLM, not 2", () => {
  assert.deepEqual(xlmAvailable(acct(0), xlm("10.0000000")), {
    reserved: "1.0000000", inOffers: "0.0000000", available: "9.0000000",
  });
});

test("each subentry and each entry it sponsors adds 0.5 XLM; each entry sponsored for it takes 0.5 off", () => {
  // Figures from mainnet wallets on 2026-11-30 (the site said 13, 27 and 12).
  assert.equal(xlmAvailable(acct(22), xlm("167013.1278130")).reserved, "12.0000000");
  assert.equal(xlmAvailable(acct(49, 1), xlm("140952.0000000")).reserved, "26.0000000");
  assert.equal(xlmAvailable(acct(20), xlm("70825.0000000")).reserved, "11.0000000");
  // A trustline someone else pays for costs this account nothing.
  assert.equal(xlmAvailable(acct(3, 0, 3), xlm("5.0000000")).reserved, "1.0000000");
  assert.equal(xlmAvailable(acct(4, 2, 1), xlm("5.0000000")).reserved, "3.5000000");
});

test("XLM in open offers isn't available; XLM that offers would buy doesn't matter", () => {
  const r = xlmAvailable(acct(20), xlm("70825.1234567", "12000.0000000", "500.0000000"));
  assert.deepEqual(r, { reserved: "11.0000000", inOffers: "12000.0000000", available: "58814.1234567" });
});

test("exact to the stroop, and never below zero", () => {
  assert.equal(xlmAvailable(acct(0), xlm("1.0000001")).available, "0.0000001");
  assert.equal(xlmAvailable(acct(0), xlm("1.0000000")).available, "0.0000000");
  // A sponsored account can hold less than its own minimum.
  assert.equal(xlmAvailable(acct(1), xlm("0.0000000")).available, "0.0000000");
  assert.equal(xlmAvailable(acct(2), xlm("2.0000000", "0.5000001")).available, "0.0000000");
  // Floats would get these wrong: 0.1 + 0.2, and a 15-digit balance.
  assert.equal(xlmAvailable(acct(0), xlm("1.3000000", "0.1000000")).available, "0.2000000");
  assert.equal(xlmAvailable(acct(0), xlm("50000000000.0000001")).available, "49999999999.0000001");
});

test("amounts convert both ways to the stroop", () => {
  assert.equal(BASE_RESERVE_STROOPS, 5_000_000n);
  for (const s of ["0.0000000", "0.0000001", "1.5000000", "922337203685.4775807"]) {
    assert.equal(_fromStroops(_toStroops(s)), s);
  }
  assert.equal(_toStroops("12"), 120_000_000n);
  assert.equal(_toStroops("0.5"), 5_000_000n);
  assert.throws(() => _toStroops("-1"));
  assert.throws(() => _toStroops("1.00000001"));
});

test("the wallet route reports these figures, and no copy of the old formula is left", () => {
  const src = fs.readFileSync(path.join(__dirname, "../server.js"), "utf8");
  const route = src.slice(src.indexOf('app.get("/api/v1/account/:address", '), src.indexOf('app.get("/api/v1/account/:address/history"'));
  assert.match(route, /const \{ reserved, inOffers, available \} = xlmAvailable\(account, bal\);/);
  assert.match(route, /available,\s+reserved,\s+inOffers,/);
  assert.doesNotMatch(src, /2 \+ account\.subentry_count \* 0\.5/);
});

test("the page shows XLM in open orders beside what it can send, and why it's less", () => {
  const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
  assert.match(html, /Can send: \$\{xlmBal \? xlmBal\.available : "0"\}\$\{xlmBal && parseFloat\(xlmBal\.inOffers\) > 0 \? ` · \$\{fmt\(parseFloat\(xlmBal\.inOffers\), 2\)\} in open orders` : ""\}\$\{PlainWords\.tipHtml\("reserve"\)\}/);
  // The (?) says what's held back (public/plain-words.js).
  const { TERMS } = require("../public/plain-words");
  assert.match(TERMS.reserve[1], /1 XLM, plus 0\.5 XLM for each token it can hold, open order, extra signer and data entry/);
});
