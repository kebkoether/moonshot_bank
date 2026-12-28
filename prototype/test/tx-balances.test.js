// The transaction page's balance changes (lib/tx-balances.js): each wallet's
// net change per asset, fee included, from Horizon's effects for the
// transaction. fixtures/tx-balances.json holds four real mainnet
// transactions with their effects, trimmed to the fields read: the first 12
// of a spray of 0.001 XLM to 98 wallets, an Aquarius swap (a contract call),
// a path payment that crossed another wallet's offer, and a failed one.

const { request } = require("./helpers");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { balanceChanges } = require("../lib/tx-balances");
const { txView } = require("../lib/tx-view");
const { app, __setTestDeps } = require("../server.js");

const F = require("./fixtures/tx-balances.json");
const of = (k) => balanceChanges(F[k].tx, F[k].ops, F[k].effects);
const byAccount = (list) => Object.fromEntries(list.map((b) => [b.account, b.changes.map((c) => `${c.amount} ${c.asset}`)]));

test("a spray: the sender's total out, fee included; each wallet's 0.001 XLM in", () => {
  const list = of("spray");
  assert.equal(list.length, 13);
  assert.equal(list[0].account, F.spray.tx.source_account, "the wallet that paid the fee first");
  assert.deepEqual(list[0].changes, [{ asset: "XLM", asset_id: "native", amount: "-0.0129800" }], "12 × 0.001 + the 0.00098 fee");
  assert.equal(list[0].fee, "0.0009800");
  for (const b of list.slice(1)) {
    assert.deepEqual(b.changes, [{ asset: "XLM", asset_id: "native", amount: "0.0010000" }]);
    assert.equal(b.fee, null);
  }
  assert.deepEqual(list.slice(1).map((b) => b.account), F.spray.ops.map((o) => o.to), "in the order the effects name them");
});

test("a swap through a contract: the wallet's two assets and its fee; the contracts' own balances aren't wallets", () => {
  assert.equal(F.swap.effects.filter((e) => e.type.startsWith("contract_")).length, 10, "the router's and pools' own credits and debits");
  assert.deepEqual(byAccount(of("swap")), {
    [F.swap.tx.source_account]: ["-0.0090939 XLM", "-100.0000000 EURC", "110.9094631 USDC"],
  });
});

test("a path payment that crossed an offer: sender, receiver and the offer's owner, each counted once", () => {
  const [op] = F.crossed.ops;
  const owner = F.crossed.effects.find((e) => e.type === "trade" && e.account !== op.from).account;
  const list = of("crossed");
  assert.equal(list[0].account, F.crossed.tx.fee_account || F.crossed.tx.source_account);
  assert.deepEqual(byAccount(list), {
    [list[0].account]: ["-0.0000100 XLM"],
    [op.to]: ["1.7787252 USDZ"],
    [op.from]: ["-31.8200000 ZARZ"], // its own trade effect is the payment's fill, not a second change
    [owner]: ["-1.7787252 USDZ", "31.8200000 ZARZ"],
  });
});

test("a failed transaction: its fee alone; changes that net to zero are left out", () => {
  assert.deepEqual(of("failed"), [{ account: F.failed.tx.source_account, changes: [{ asset: "XLM", asset_id: "native", amount: "-0.0000100" }], fee: "0.0000100" }]);
  const me = F.crossed.ops[0].to;
  const tx = { ...F.crossed.tx, fee_account: F.crossed.tx.source_account, fee_charged: "0" };
  const back = [
    { paging_token: `${F.crossed.ops[0].id}-1`, account: me, type: "account_credited", amount: "5.0000000", asset_type: "native", created_at: tx.created_at },
    { paging_token: `${F.crossed.ops[0].id}-2`, account: me, type: "account_debited", amount: "5.0000000", asset_type: "native", created_at: tx.created_at },
  ];
  assert.deepEqual(balanceChanges(tx, F.crossed.ops, back), [], "in and out again: nothing; and no fee charged");
});

test("txView: balance changes when the effects are given, else null", () => {
  const opts = { recordOf: (op) => ({ id: op.id }), describeOp: () => ({}) };
  assert.equal(txView(F.crossed.tx, F.crossed.ops, opts).balanceChanges, null);
  assert.equal(txView(F.crossed.tx, F.crossed.ops, { ...opts, effects: F.crossed.effects }).balanceChanges.length, 4);
});

// ── The route ───────────────────────────────────────────────────────────────

let pages; // the effects, a page each, or an Error
const effectCalls = [];
function effectsPage(i) {
  if (pages instanceof Error) throw pages;
  return { records: pages[i] || [], next: async () => { effectCalls.push(i + 1); return effectsPage(i + 1); } };
}
__setTestDeps({
  getHorizon: () => ({
    transactions: () => ({ transaction: () => ({ call: async () => F.crossed.tx }) }),
    operations: () => ({
      forTransaction: () => ({ limit: () => ({ call: async () => ({ records: F.crossed.ops }) }) }),
      forAccount: () => ({ order: () => ({ limit: () => ({ call: async () => ({ records: [] }) }) }) }),
    }),
    effects: () => ({ forTransaction: () => ({ limit: (n) => ({ call: async () => { effectCalls.push(0); assert.equal(n, 200); return effectsPage(0); } }) }) }),
  }),
});
const filler = (n) => Array.from({ length: n }, (_, i) => ({ paging_token: `${F.crossed.ops[0].id}-${100 + i}`, account: F.crossed.ops[0].to, type: "signer_created" }));

test("GET /api/v1/tx/:hash reads all the effects, page by page; without them, no balance changes", async () => {
  const url = `/api/v1/tx/${F.crossed.tx.hash}`;
  pages = [F.crossed.effects];
  let res = await request(app, "GET", url);
  assert.equal(res.status, 200, res.raw);
  assert.equal(res.body.balanceChanges.length, 4);

  // A second page, read because the first was full.
  effectCalls.length = 0;
  pages = [[...F.crossed.effects.slice(0, 2), ...filler(198)], F.crossed.effects.slice(2)];
  res = await request(app, "GET", url);
  assert.deepEqual(effectCalls, [0, 1]);
  assert.deepEqual(byAccount(res.body.balanceChanges), byAccount(of("crossed")));

  // More than 10 full pages: not all of them, so none.
  effectCalls.length = 0;
  pages = Array.from({ length: 11 }, () => filler(200));
  res = await request(app, "GET", url);
  assert.equal(effectCalls.length, 10, "stops after 10 pages");
  assert.equal(res.body.balanceChanges, null);
  assert.equal(res.status, 200);

  // Horizon failing on them: the page still loads, without the summary.
  pages = new Error("socket hang up");
  res = await request(app, "GET", url);
  assert.equal(res.status, 200);
  assert.equal(res.body.balanceChanges, null);
  assert.equal(res.body.operations.length, 1);
});

// ── The page ────────────────────────────────────────────────────────────────

const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
function lift(name) {
  const at = html.indexOf(`function ${name}(`);
  assert.ok(at > 0, `the page has ${name}`);
  const start = html.lastIndexOf("\n", at) + 1;
  const src = html.slice(start);
  return src.slice(0, src.indexOf("\n    }\n") + 6);
}
const escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
// The page's own functions; the transaction page also calls the caution box's when the page has one.
const fns = ["balanceSummaryHtml", "transactionPageHtml", "shortenAddr", "timeAgo", "contractCallText", "txIcon", "walletAvatar", "walletChip", "txKind", "txHeadline"].concat(html.includes("    function txWarningsHtml(") ? ["txWarningsHtml"] : []);
const P = new Function("escapeHtml", "WalletUrl", "PlainWords", `${fns.map(lift).join("\n")}\nreturn { balanceSummaryHtml, transactionPageHtml };`)(escapeHtml, require("../public/wallet-url"), require("../public/plain-words"));
const lines = (out) => (out.match(/<div class="tx-page-balance">.*?<\/div><\/div>/gs) || []).map((l) => l.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
const short = (a) => `${a.slice(0, 6)}...${a.slice(-4)}`;

test("the summary: one line per wallet, wallets given the same amount on one line, the fee said", () => {
  assert.equal(P.balanceSummaryHtml({ balanceChanges: null }), "");
  assert.equal(P.balanceSummaryHtml({ balanceChanges: [] }), "");

  const spray = P.balanceSummaryHtml({ balanceChanges: of("spray") });
  assert.match(spray, /Balance changes <span class="tx-page-count">13 wallets<\/span>/);
  assert.deepEqual(lines(spray), [
    `${short(F.spray.tx.source_account)} −0.01298 XLM (fee of 0.00098 XLM included)`,
    "12 wallets +0.001 XLM each",
  ]);
  assert.match(spray, /<span class="tx-page-out">−0\.01298 XLM<\/span>/);
  assert.match(spray, /<span class="tx-page-in">\+0\.001 XLM<\/span> each/);

  // Two alike aren't grouped; the fee's XLM comes last; thousands grouped; asset codes escaped.
  const me = F.swap.tx.source_account;
  const out = P.balanceSummaryHtml({ balanceChanges: [
    ...of("swap"),
    { account: F.crossed.ops[0].to, changes: [{ asset: "USDZ", asset_id: "X", amount: "1.0000000" }], fee: null },
    { account: F.crossed.ops[0].from, changes: [{ asset: "USDZ", asset_id: "X", amount: "1.0000000" }], fee: null },
    { account: F.crossed.tx.source_account, changes: [{ asset: "<b>Z</b>", asset_id: "Y", amount: "1234567.5000000" }], fee: null },
  ] });
  assert.deepEqual(lines(out), [
    `${short(me)} −100 EURC · +110.9094631 USDC · −0.0090939 XLM (fee of 0.0090939 XLM included)`,
    `${short(F.crossed.ops[0].to)} +1 USDZ`,
    `${short(F.crossed.ops[0].from)} +1 USDZ`,
    `${short(F.crossed.tx.source_account)} +1,234,567.5 &lt;b&gt;Z&lt;/b&gt;`,
  ]);
  assert.ok(!out.includes("<b>Z"), "escaped");
  assert.match(out, new RegExp(`<a href="#/account/${me}" title="${me}">`), "each wallet a link");

  // Only the fee: said so.
  assert.deepEqual(lines(P.balanceSummaryHtml({ balanceChanges: of("failed") })), [`${short(F.failed.tx.source_account)} −0.00001 XLM (the fee)`]);
});

const view = (k, extra = {}) => ({
  ...txView(F[k].tx, F[k].ops, { recordOf: (op) => ({ id: op.id, type: op.type }), describeOp: () => ({ text: "Sent 0.001 XLM" }), effects: F[k].effects }),
  ...extra,
});

test("the page: the summary above the actions; a long list of actions or wallets folded after 10", () => {
  const swap = P.transactionPageHtml(view("swap"));
  assert.ok(swap.includes('<div class="tx-page-balances">') && swap.indexOf("Balance changes") < swap.indexOf("What it did"), "the summary, above the operations");
  assert.doesNotMatch(swap, /<details/, "one operation, one wallet: nothing folded");

  // 30 operations and 31 wallets: 10 of each shown, the rest folded.
  const many = view("spray");
  const ops = Array.from({ length: 30 }, (_, i) => ({ ...many.operations[i % 12], id: String(i), source: many.sourceAccount, description: `Sent 0.001 XLM (${i})` }));
  const accounts = [many.sourceAccount, ...Array.from({ length: 30 }, (_, i) => many.accounts[1 + (i % 12)].slice(0, 50) + String(100000 + i).slice(-6))];
  const out = P.transactionPageHtml({ ...many, operations: ops, accounts });
  const [shown, folded] = out.split('<details class="tx-page-more"><summary>Show the other 20 actions</summary>');
  assert.ok(folded, "the operations fold after 10");
  assert.equal((shown.match(/class="tx-page-op"/g) || []).length, 10);
  assert.match(folded, /Sent 0\.001 XLM \(29\)/, "the rest are there");
  assert.match(out, /Wallets involved <span class="tx-page-count">31<\/span>/);
  assert.match(out, /<details class="tx-page-more"><summary>Show the other 21 wallets<\/summary>/);
  assert.equal((out.split("Show the other 21 wallets")[0].split("Wallets involved")[1].match(/<a href="#\/account\//g) || []).length, 10);

  // 12 or fewer: all shown.
  const twelve = P.transactionPageHtml({ ...many, operations: ops.slice(0, 12), accounts: accounts.slice(0, 12) });
  assert.doesNotMatch(twelve, /<details/);
  assert.equal((twelve.match(/class="tx-page-op"/g) || []).length, 12);
});
