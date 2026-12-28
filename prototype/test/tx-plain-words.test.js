// The transaction page in everyday words, with a (?) for the terms that stay.
//
// The page said "Ledger", "5 ops", "of 0.0005 XLM offered · 10% of the bid",
// "Fee payer: the source", "(hash memo)", and badged each operation with
// Horizon's code name ("path payment strict send"). It now says block,
// actions, "Offered up to", "the same wallet", "(a code)", and names each
// action the way the wallet page does (public/plain-words.js). The tips:
// the transaction ID, the network fee, the most offered, actions, the memo
// and the block. fixtures/tx-pages.json holds four real transactions.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { txView } = require("../lib/tx-view");
const { describe } = require("../lib/describe");
const W = require("../public/plain-words");
const TX = require("./fixtures/tx-pages.json");

const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
function lift(name) {
  const at = html.indexOf(`function ${name}(`);
  assert.ok(at > 0, `the page has ${name}`);
  const start = html.lastIndexOf("\n", at) + 1;
  const src = html.slice(start);
  return src.slice(0, src.indexOf("\n    }\n") + 6);
}
const escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const fns = ["transactionPageHtml", "txWarningsHtml", "balanceSummaryHtml", "txIcon", "walletAvatar", "walletChip", "txKind", "txHeadline", "shortenAddr", "timeAgo", "contractCallText"];
const P = new Function("escapeHtml", "WalletUrl", "PlainWords", `${fns.map(lift).join("\n")}\nreturn { ${fns.join(", ")} };`)(escapeHtml, require("../public/wallet-url"), W);

const view = (k, extra = {}) => ({
  ...txView(TX[k].tx, TX[k].ops, {
    recordOf: (op) => ({ id: op.id, type: op.type, from: op.from, to: op.to, ...(op.type === "invoke_host_function" && { contractId: "CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK", contractFunction: "swap_chained", transfers: [] }) }),
    describeOp: (op, address) => describe(op, { address, lookalikeOf: null, dustBelowXLM: 0.01 }),
  }),
  ...extra,
});
/** The page's words: tags, tooltips and (?) labels left out. */
const text = (out) => out.replace(/<button type="button" class="help-tip"[^>]*>\?<\/button>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const tips = (out) => [...out.matchAll(/class="help-tip" data-defi-tip="([^"]+)"/g)].map((m) => JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&")).title);

test("no Stellar code names on the page, for any of the four transactions", () => {
  for (const k of Object.keys(TX)) {
    const words = text(P.transactionPageHtml(view(k)));
    assert.doesNotMatch(words, /\b(path payment|invoke host function|change trust|ops|ledger|of the bid|fee payer|the source)\b/i, k);
    // A contract's own function name stays as it is ("Called swap_chained on …").
    assert.doesNotMatch(words.replace(/Called \S+ on/g, ""), /[a-z]_[a-z]/, `${k}: no underscores`);
  }
});

test("each action's badge is its plain name, with Stellar's name on hover", () => {
  const memo = P.transactionPageHtml(view("memo"));
  const badges = [...memo.matchAll(/<span class="tx-type [a-z_]+"><span title="([^"]+)">([^<]+)<\/span><\/span>/g)];
  assert.equal(badges.length, 5);
  for (const [, title, name] of badges) {
    assert.equal(name, "Payment");
    assert.match(title, /Stellar&#39;s name: payment\.$/);
  }
  // The row refines the name: a path payment to itself is a swap, to
  // someone else a converted payment; a token added or removed.
  const base = view("memo");
  const me = base.sourceAccount;
  const ops = [
    { ...base.operations[0], type: "path_payment_strict_send", from: me, to: me },
    { ...base.operations[1], type: "path_payment_strict_receive", from: me, to: base.operations[1].to },
    { ...base.operations[2], type: "change_trust", limit: "0.0000000" },
  ];
  const names = [...P.transactionPageHtml({ ...base, operations: ops }).matchAll(/<span class="tx-type [a-z_]+"><span title="[^"]+">([^<]+)<\/span><\/span>/g)].map((m) => m[1]);
  assert.deepEqual(names, ["Swap", "Converted payment", "Removed token"]);
});

test("an action with no sentence of its own reads as its plain name", () => {
  const base = view("memo");
  const ops = [{ ...base.operations[0], type: "bump_sequence", description: "" }, { ...base.operations[1], type: "set_options", description: "" }];
  const out = P.transactionPageHtml({ ...base, operations: ops });
  assert.match(out, /<div class="txp-action">Counter update<\/div>/);
  assert.match(out, /<div class="tx-page-sentence">Wallet settings<\/div>/);
  assert.match(out, /<div class="txp-card-title">First action<\/div><div class="txp-card-sub">The first of 2 actions<\/div>/);
  const one = P.transactionPageHtml({ ...base, operations: ops.slice(0, 1) });
  assert.match(one, /<div class="txp-card-title">Action<\/div><div class="txp-card-sub">The only action<\/div>/);
  assert.match(P.transactionPageHtml({ ...base, operations: [] }), /<div class="txp-action">No actions<\/div>/);
});

test("the headline: kinds that read as code are in words, anything else by its plain name", () => {
  const kind = (op) => P.txKind(op)[0];
  assert.equal(kind({ type: "change_trust", limit: "922337203685.4775807" }), "token added");
  assert.equal(kind({ type: "change_trust", limit: "0.0000000" }), "token removed");
  assert.equal(kind({ type: "change_trust" }), "token added");
  assert.equal(kind({ type: "set_options" }), "settings change");
  assert.equal(kind({ type: "liquidity_pool_deposit" }), "pool deposit");
  assert.equal(kind({ type: "liquidity_pool_withdraw" }), "pool withdrawal");
  assert.equal(kind({ type: "restore_footprint" }), "contract restore");
  assert.equal(kind({ type: "some_new_op" }), "some new op");
  assert.deepEqual(P.txHeadline({ operations: [{ type: "change_trust", limit: "1" }, { type: "change_trust", limit: "1" }] }), { text: "2 tokens added", icon: "balance" });
  assert.deepEqual(P.txHeadline({ operations: [{ type: "bump_sequence" }, { type: "bump_sequence" }, { type: "bump_sequence" }] }), { text: "3 counter update actions", icon: "ops" });
  assert.deepEqual(P.txHeadline({ operations: [{ type: "set_options" }] }), { text: "Settings change", icon: "user" });
  assert.deepEqual(P.txHeadline({ operations: [{ type: "liquidity_pool_withdraw" }, { type: "liquidity_pool_withdraw" }] }), { text: "2 pool withdrawals", icon: "balance" });
  assert.deepEqual(P.txHeadline({ operations: [{ type: "liquidity_pool_deposit" }, { type: "liquidity_pool_deposit" }] }), { text: "2 pool deposits", icon: "balance" });
  assert.deepEqual(P.txHeadline({ operations: [{ type: "set_options" }, { type: "set_options" }] }), { text: "2 settings changes", icon: "user" });
  for (const type of Object.keys(W.OPS)) assert.doesNotMatch(P.txKind({ type })[0], /_/, type);
});

test("the cards in words: block, network fee, the most offered, actions, made by", () => {
  const memo = P.transactionPageHtml(view("memo"));
  assert.match(memo, /<div class="txp-hero-meta">Block 66,062,242</);
  assert.match(memo, /<span>Transaction ID<button type="button" class="help-tip"/);
  assert.match(memo, /<div class="txp-card-title">Network fee<button type="button" class="help-tip"[^>]*>\?<\/button><\/div><div class="txp-card-sub">Paid even if it fails<\/div>/);
  assert.match(memo, /Offered up to 0\.0005 <span class="txp-nowrap">XLM<button type="button" class="help-tip"[^>]*>\?<\/button><\/span><\/div>/);
  assert.match(memo, /<span>charged<\/span><span>10% of that<\/span>/);
  assert.match(memo, /<div class="txp-card-title">Actions<button type="button" class="help-tip"[^>]*>\?<\/button><\/div><div class="txp-card-sub">1 kind<\/div>/);
  assert.match(memo, /<div class="txp-big">5 <small>actions<\/small><\/div>/);
  assert.match(memo, /<div class="txp-card-title">Made by<\/div><div class="txp-card-sub">The wallet that started it<\/div>/);
  assert.match(memo, /<div class="txp-kv"><span>Fee paid by<\/span><span>the same wallet<\/span><\/div>/);
  assert.match(memo, /<div class="txp-kv"><span>Block<button type="button" class="help-tip"[^>]*>\?<\/button><\/span><span>66,062,242<\/span><\/div>/);
  assert.match(memo, /What it did <span class="tx-page-count">5 actions<\/span><\/h3><\/div><div class="txp-card-sub">In the order they ran<\/div>/);
  const one = P.transactionPageHtml(view("swap"));
  assert.match(one, /<div class="txp-big">1 <small>action<\/small><\/div>/);
  assert.match(one, /What it did <span class="tx-page-count">1 action<\/span>/);
  assert.match(P.transactionPageHtml(view("failed")), /It failed, so none of its actions took effect\./);
});

test("the (?) tips on the page, each explained", () => {
  assert.deepEqual(tips(P.transactionPageHtml(view("memo"))), ["Transaction ID", "Network fee", "The most it offered", "Actions", "Memo", "Block"]);
  // No most-offered known: no tip for it.
  assert.ok(!tips(P.transactionPageHtml(view("memo", { maxFee: null }))).includes("The most it offered"));
  const { TERMS } = W;
  assert.match(TERMS.memo[1], /Exchanges use it to tell whose deposit is whose/);
  assert.match(TERMS.operations[1], /Stellar calls them operations/);
  assert.match(TERMS.ledger[1], /Stellar adds transactions in blocks it calls ledgers/);
});

test("the memo's kind in words", () => {
  const memo = (memoType, value) => text(P.transactionPageHtml(view("swap", { memoType, memo: value }))).match(/Memo (.*?) Fee paid by/)[1].trim();
  assert.equal(memo("text", "hello"), "hello");
  assert.equal(memo("id", "123456"), "123456 (a number)");
  assert.equal(memo("hash", "ab".repeat(32)), `${"ab".repeat(32)} (a code)`);
  assert.equal(memo("return", "cd".repeat(32)), `${"cd".repeat(32)} (a refund code)`);
  assert.equal(memo("new", "x"), "x (new memo)");
  assert.equal(memo("none", null), "None");
});

test("balance changes: what the numbers are, in words", () => {
  const out = P.balanceSummaryHtml({ balanceChanges: [
    { account: TX.memo.tx.source_account, changes: [{ asset: "XLM", asset_id: "native", amount: "-1.0000000" }], fee: null },
    { account: TX.swap.tx.source_account, changes: [{ asset: "XLM", asset_id: "native", amount: "1.0000000" }], fee: null },
  ] });
  assert.match(out, /<div class="txp-card-sub">What each wallet gained or lost, fees included · 1 received · 1 sent<\/div>/);
});
