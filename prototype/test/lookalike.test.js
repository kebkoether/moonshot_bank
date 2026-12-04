// The Transactions tab marks a counterparty that looks like an address the
// wallet paid (address poisoning).
//
// After a wallet pays someone, look-alike accounts send it tiny amounts from
// addresses with the same first and last characters, hoping the owner copies
// one from the history next time. On mainnet: a wallet paid GAL2IM…2QBH
// 2,000 XLM, and two minutes later GAL2JC…2QBH sent it 0.01 XLM, just at the
// threshold #177 hides below, so it shows. Another paid GA5XIG…4GGKTM 10,000
// XLM and got 0.001 and 0.0001 XLM from GA5XJK…VPGKTM and GA5X7H…J3GKTM.

const { request } = require("./helpers");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { Keypair } = require("@stellar/stellar-sdk");
const { isLookalike, lookalikes } = require("../lib/lookalike");

// Addresses from those two mainnet histories.
const REAL1 = "GAL2IMMFZQD2MDT4GOMTPFIB6HQSVNY7PZRWELUMJYJTH7JLLZWG2QBH";
const FAKE1 = "GAL2JCCCQSZ42UHATMK5YNDXEUU7D32SJO3EWOLZVARHUZVF6LUJ2QBH";
const REAL2 = "GA5XIGA5C7QTPTWXQHY6MCJRMTRZDOSHR6EFIBNDQTCQHG262N4GGKTM";
const FAKE2 = "GA5XJKBJHJVJ3TYCNOGIFSOCTUIJMNDNSP2ZJMQCIEKARJQUKIVPGKTM";
const FAKE3 = "GA5X7HGTNGWUSY5RLBFONBDF3WM2UAFZ5IEAP645PSF3I2Q75NJ3GKTM";
const REAL3 = "GCDBX7GTQWJFTAJCJUGV4KXJZE6Q527YRLW75GYDJ2ODSVBOXCS4W7VS";
const FAKE4 = "GCPAEAF422GQSAQGNE5C7TZ7ZYUWI5T5YBIZDTP7JONQ2Q3PUIASW7VS"; // only the last 4 match

// ── What looks alike ────────────────────────────────────────────────────────

test("the same last 4 characters, or the same first 5, look alike", () => {
  assert.equal(isLookalike(FAKE1, REAL1), true);
  assert.equal(isLookalike(FAKE2, REAL2), true);
  assert.equal(isLookalike(FAKE3, REAL2), true);
  assert.equal(isLookalike(FAKE4, REAL3), true);
  // The first 5 alone (and the last 4 different).
  const first5 = REAL1.slice(0, 5) + FAKE2.slice(5);
  assert.equal(isLookalike(first5, REAL1), true);
  // The first 4 and last 3 isn't enough; nor is an address itself, or nothing.
  const near = REAL1.slice(0, 4) + FAKE2.slice(4, 53) + REAL1.slice(-3);
  assert.equal(isLookalike(near, REAL1), false);
  assert.equal(isLookalike(REAL1, REAL1), false);
  assert.equal(isLookalike(REAL1, undefined), false);
  // 200 random pairs: none.
  for (let i = 0; i < 200; i++) {
    const a = Keypair.random().publicKey(), b = Keypair.random().publicKey();
    if (a.slice(-4) !== b.slice(-4) && a.slice(0, 5) !== b.slice(0, 5)) assert.equal(isLookalike(a, b), false);
  }
});

// ── Which operations are marked ─────────────────────────────────────────────

const ME = Keypair.random().publicKey();
const STRANGER = Keypair.random().publicKey();
let n;
const pay = (from, to, amount = "100.0000000", type = "payment") => ({ id: String(n--), type, from, to, amount, asset_type: "native" });
const fund = (funder, account) => ({ id: String(n--), type: "create_account", funder, account, starting_balance: "5.0000000" });

test("an address that looks like one the wallet paid is marked; the one paid isn't, nor anyone else", () => {
  n = 100;
  const ops = [pay(FAKE1, ME, "0.0100000"), pay(ME, REAL1, "2000.0000000"), pay(STRANGER, ME, "5.0000000"), pay(FAKE2, ME, "0.0010000")];
  const marks = lookalikes(ops, ME);
  assert.deepEqual([...marks], [["100", REAL1]]);
});

test("paying two look-alike addresses marks both; funding an account and path payments count as paying", () => {
  n = 100;
  const ops = [pay(ME, FAKE2, "10.0000000", "path_payment_strict_send"), fund(ME, REAL2), pay(ME, REAL2, "10000.0000000")];
  const marks = lookalikes(ops, ME);
  assert.deepEqual([...marks], [["100", REAL2], ["99", FAKE2], ["98", FAKE2]]);
});

test("the address a look-alike is tied to is the most recently paid of those it resembles", () => {
  n = 100;
  // FAKE3 shares REAL2's first 4 and last 4; FAKE2 shares the same. Paid
  // FAKE2 more recently than REAL2.
  const ops = [pay(FAKE3, ME, "0.0001000"), pay(ME, FAKE2, "1.0000000"), pay(ME, REAL2, "1.0000000")];
  assert.equal(lookalikes(ops, ME).get("100"), FAKE2);
});

test("payments to itself, an account funding this one, and no payments at all mark nothing", () => {
  n = 100;
  assert.equal(lookalikes([pay(ME, ME), pay(FAKE1, ME, "0.0100000")], ME).size, 0);
  assert.equal(lookalikes([fund(REAL1, ME), pay(FAKE1, ME, "0.0100000")], ME).size, 0);
  assert.equal(lookalikes([], ME).size, 0);
});

// ── The route ───────────────────────────────────────────────────────────────

const { app, __setTestDeps } = require("../server.js");
let ops;
let limitsAsked;
function op(fields) {
  const id = String(1_000_000 - ops.length);
  ops.push({ id, paging_token: id, created_at: "2026-11-24T00:00:00Z", transaction_hash: "ab".repeat(32), source_account: ME, ...fields });
}
__setTestDeps({
  getHorizon: () => ({
    operations: () => ({
      forAccount: () => {
        const q = { cursor: null, limit: 10 };
        const b = {
          order: () => b,
          limit: (x) => { q.limit = x; limitsAsked.push(x); return b; },
          cursor: (c) => { q.cursor = c; return b; },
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
test.beforeEach(() => { ops = []; limitsAsked = []; });

async function history(query = "") {
  const res = await request(app, "GET", `/api/v1/account/${ME}/history?limit=30${query}`);
  assert.equal(res.status, 200, res.raw);
  return res.body;
}

test("the tab: a look-alike's payment that isn't hidden carries lookalikeOf; hidden ones are still left out", async () => {
  op({ type: "payment", from: FAKE1, to: ME, asset_type: "native", amount: "0.0100000" }); // at the threshold: shown
  op({ type: "payment", from: FAKE2, to: ME, asset_type: "native", amount: "0.0010000" }); // dust: hidden
  op({ type: "payment", from: ME, to: REAL1, asset_type: "native", amount: "2000.0000000" });
  op({ type: "payment", from: STRANGER, to: ME, asset_type: "native", amount: "5.0000000" });
  const h = await history();
  assert.deepEqual(h.history.map((x) => [x.from === ME ? x.to : x.from, x.lookalikeOf || null]), [
    [FAKE1, REAL1], [REAL1, null], [STRANGER, null],
  ]);
  assert.deepEqual(h.hidden, { dust: 1, claimable: 0 });
});

test("the tab: the payment a look-alike copies can be past the 30 shown, on the page read", async () => {
  op({ type: "payment", from: FAKE1, to: ME, asset_type: "native", amount: "0.0100000" });
  for (let i = 0; i < 40; i++) op({ type: "payment", from: STRANGER, to: ME, asset_type: "native", amount: "1.0000000" });
  op({ type: "payment", from: ME, to: REAL1, asset_type: "native", amount: "2000.0000000" }); // 42nd
  const h = await history();
  assert.equal(h.history.length, 30);
  assert.equal(h.history[0].lookalikeOf, REAL1);
});

test("showing everything: a page of 200 is read for context, 30 shown, and the cursor is the 30th", async () => {
  for (let i = 0; i < 40; i++) op({ type: "payment", from: i % 2 ? FAKE2 : FAKE3, to: ME, asset_type: "native", amount: "0.0001000" });
  for (let i = 0; i < 100; i++) op({ type: "payment", from: STRANGER, to: ME, asset_type: "native", amount: "1.0000000" });
  op({ type: "payment", from: ME, to: REAL2, asset_type: "native", amount: "10000.0000000" }); // 141st: beyond the 30 shown
  for (let i = 0; i < 100; i++) op({ type: "payment", from: STRANGER, to: ME, asset_type: "native", amount: "1.0000000" });
  const h = await history("&all=1");
  assert.deepEqual(limitsAsked, [200]);
  assert.equal(h.history.length, 30);
  assert.ok(h.history.every((x) => x.lookalikeOf === REAL2), "all 30 are FAKE2/FAKE3 dust, tied to REAL2");
  assert.equal(h.cursor, ops[29].paging_token);
  // Next page: from the 31st; the 10 left of the dust are still marked.
  const next = await request(app, "GET", `/api/v1/account/${ME}/history?limit=30&all=1&cursor=${h.cursor}`);
  assert.equal(next.body.history[0].id, ops[30].id);
  assert.equal(next.body.history.filter((x) => x.lookalikeOf).length, 10);
});

test("a path payment sent with strict send has its accounts and amounts (its row was empty)", async () => {
  op({ type: "path_payment_strict_send", from: ME, to: STRANGER, amount: "1.0185925", source_amount: "0.0025036", asset_code: "USDC", source_asset_code: undefined });
  const [x] = (await history()).history;
  assert.deepEqual({ from: x.from, to: x.to, amount: x.amount, sourceAmount: x.sourceAmount, assetCode: x.assetCode, sourceAssetCode: x.sourceAssetCode },
    { from: ME, to: STRANGER, amount: "1.0185925", sourceAmount: "0.0025036", assetCode: "USDC", sourceAssetCode: "XLM" });
});

// ── The page ────────────────────────────────────────────────────────────────

test("the row's tag: what it looks like, both addresses in full, incoming or paid", () => {
  // The page's own function, lifted from index.html.
  const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
  const at = html.indexOf("function lookalikeBadge(tx, me) {");
  assert.ok(at > 0, "the page has lookalikeBadge");
  const src = html.slice(at);
  const fnSrc = src.slice(0, src.indexOf("\n    }\n") + 6);
  const escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const lookalikeBadge = new Function("escapeHtml", `${fnSrc}\nreturn lookalikeBadge;`)(escapeHtml);
  assert.equal(lookalikeBadge({ type: "payment", from: STRANGER, to: ME }, ME), "");
  const incoming = lookalikeBadge({ type: "payment", from: FAKE1, to: ME, lookalikeOf: REAL1 }, ME);
  assert.match(incoming, /^ <span class="lookalike-badge" title="[^"]+">look-alike<\/span>$/);
  assert.match(incoming, new RegExp(`This address, ${FAKE1}, looks like ${REAL1}, which this wallet paid`));
  assert.match(incoming, /address poisoning\)\. Check every character\./);
  const paid = lookalikeBadge({ type: "payment", from: ME, to: FAKE2, lookalikeOf: REAL2 }, ME);
  assert.match(paid, new RegExp(`This wallet also paid ${REAL2}, which looks like this address, ${FAKE2}`));
  const funded = lookalikeBadge({ type: "create_account", funder: ME, account: FAKE2, lookalikeOf: REAL2 }, ME);
  assert.match(funded, new RegExp(`also paid ${REAL2}, which looks like this address, ${FAKE2}`));
  // The rows that show a counterparty carry it.
  assert.match(html, /<strong>\$\{dir\}<\/strong> \$\{shortenAddr\(other\)\}\$\{lookalikeBadge\(tx, currentData\.address\)\}/);
  assert.match(html, /Funded <strong>\$\{shortenAddr\(tx\.account\)\}<\/strong>\$\{lookalikeBadge\(tx, currentData\.address\)\}/);
  assert.match(html, /\.lookalike-badge \{/);
});
