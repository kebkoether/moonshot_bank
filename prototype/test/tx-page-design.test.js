// The transaction page's look: a headline with an icon and status, the hash
// with a copy button, cards (what it did first, the fee against the most it
// offered, the time, the operation types, the source), wallets with their
// pictures, numbered operations. fixtures/tx-pages.json holds the four real
// transactions #213's tests use: an Aquarius swap, a five-payment payout, a
// fee bump and a failed path payment.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { txView } = require("../lib/tx-view");
const { describe } = require("../lib/describe");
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
const P = new Function("escapeHtml", "WalletUrl", "PlainWords", `${fns.map(lift).join("\n")}\nreturn { ${fns.join(", ")} };`)(escapeHtml, require("../public/wallet-url"), require("../public/plain-words"));

const view = (k, extra = {}) => ({
  ...txView(TX[k].tx, TX[k].ops, {
    recordOf: (op) => ({ id: op.id, type: op.type, from: op.from, to: op.to, ...(op.type === "invoke_host_function" && { contractId: "CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK", contractFunction: "swap_chained", transfers: [] }) }),
    describeOp: (op, address) => describe(op, { address, lookalikeOf: null, dustBelowXLM: 0.01 }),
  }),
  ...extra,
});

test("the headline: one action by its kind, several alike counted, a mix as actions", () => {
  assert.deepEqual(P.txHeadline(view("swap")), { text: "Swap on Aquarius", icon: "swap" });
  assert.deepEqual(P.txHeadline(view("memo")), { text: "5 payments", icon: "swap" });
  assert.deepEqual(P.txHeadline({ operations: [{ type: "payment" }] }), { text: "Payment", icon: "swap" });
  assert.deepEqual(P.txHeadline({ operations: [{ type: "payment" }, { type: "create_account" }, { type: "change_trust" }] }), { text: "3 actions", icon: "ops" });
  assert.deepEqual(P.txHeadline({ operations: [{ type: "invoke_host_function", protocol: "Blend", description: "Lent 5 USDC" }, { type: "invoke_host_function", protocol: "Blend", description: "Borrowed 1 XLM" }] }), { text: "2 Blend contract calls", icon: "code" });
  assert.deepEqual(P.txHeadline({ operations: [] }), { text: "Transaction", icon: "ops" });
  // Path payments: to itself a swap, to someone else a payment.
  assert.equal(P.txKind({ type: "path_payment_strict_send", from: "GA", to: "GA" })[0], "swap");
  assert.equal(P.txKind({ type: "path_payment_strict_receive", from: "GA", to: "GB" })[0], "payment");
  assert.equal(P.txKind({ type: "create_account" })[0], "new wallet");
  assert.equal(P.txKind({ type: "manage_buy_offer" })[0], "order");
  assert.equal(P.txKind({ type: "bump_sequence" })[0], "counter update");
});

test("wallet pictures: the same for the same wallet, different for others, mirrored, and safe", () => {
  const a = TX.memo.tx.source_account;
  const b = TX.swap.tx.source_account;
  assert.equal(P.walletAvatar(a), P.walletAvatar(a));
  assert.notEqual(P.walletAvatar(a), P.walletAvatar(b));
  const hue = (svg) => svg.match(/fill="hsl\((\d+) 62%/)[1];
  assert.notEqual(hue(P.walletAvatar(a)), hue(P.walletAvatar(b)), "each wallet its own colour");
  const cells = [...P.walletAvatar(a).matchAll(/<rect x="(\d)" y="(\d)" width="1"/g)].map((m) => `${m[1]},${m[2]}`);
  for (const c of cells) {
    const [x, y] = c.split(",").map(Number);
    assert.ok(cells.includes(`${4 - x},${y}`), "left and right sides mirror");
  }
  assert.match(P.walletAvatar('"><script>'), /^<svg class="txp-avatar"/, "made from numbers only");
  assert.doesNotMatch(P.walletAvatar('"><script>'), /script/);
  const chip = P.walletChip(a);
  assert.match(chip, new RegExp(`^<span class="txp-wallet"><svg class="txp-avatar".*</svg><a href="#/account/${a}" title="${a}">${a.slice(0, 6)}\\.\\.\\.${a.slice(-4)}</a></span>$`));
});

test("the headline row: kind, status, the hash with a copy button, block and date, stellar.expert", () => {
  const out = P.transactionPageHtml(view("memo"));
  assert.match(out, /<span class="txp-hero-icon swap">/);
  assert.match(out, /<h2>5 payments <span class="tx-page-status ok"><i><\/i>Successful<\/span><\/h2>/);
  assert.match(out, new RegExp(`<span class="tx-page-hash">${TX.memo.tx.hash}</span><button type="button" class="txp-copy" data-copy="${TX.memo.tx.hash}" title="Copy the hash"`));
  assert.match(out, /<div class="txp-hero-meta">Block 66,062,242<span class="txp-sep">·<\/span>Dec 18, 2026, /);
  assert.match(out, /<a class="txp-button" href="https:\/\/stellar.expert\/explorer\/public\/tx\/[0-9a-f]{64}" target="_blank" rel="noopener noreferrer">View on stellar.expert/);
  const failed = P.transactionPageHtml(view("failed"));
  assert.match(failed, /<span class="txp-hero-icon fail">/);
  assert.match(failed, /<h2>Swap <span class="tx-page-status failed"><i><\/i>Failed<\/span><\/h2>/);
  assert.match(failed, /<div class="txp-action failed">/, "the action struck through");
});

test("the cards: action, fee against the most offered, time, kinds of action, who made it", () => {
  const memo = P.transactionPageHtml(view("memo"));
  // Action: the first one, how many more.
  assert.match(memo, /The first of 5 actions<\/div><\/div><span class="txp-chip">\+4 more<\/span>/);
  assert.match(memo, /<div class="txp-action">Sent 0\.00244 TREAD to GC5BIF\.\.\.LPIR<\/div>/);
  // Fee: charged, offered, the share.
  assert.equal(view("memo").maxFee, "0.0005000");
  assert.match(memo, /<div class="txp-big">0\.00005 <small>XLM<\/small><\/div>/);
  assert.match(memo, /Offered up to 0\.0005 <span class="txp-nowrap">XLM<button type="button" class="help-tip"/);
  assert.match(memo, /<span>charged<\/span><span>10% of that<\/span>/);
  assert.match(P.transactionPageHtml(view("failed")), /<span>100% of that<\/span>/, "trailing zeros dropped");
  const swap = P.transactionPageHtml(view("swap"));
  assert.match(swap, /Offered up to 0\.0202897 <span class="txp-nowrap">XLM</);
  assert.match(swap, /<span>44\.82% of that<\/span>/);
  assert.match(swap, /<i style="width:44\.8%"><\/i>/);
  const bump = P.transactionPageHtml(view("bump"));
  assert.match(bump, /Paid by another wallet/);
  assert.match(bump, new RegExp(`<div class="txp-card-foot">Paid by <span class="txp-wallet">.*?<a href="#/account/${TX.bump.tx.fee_account}"`));
  // Time: how long ago, the weekday.
  assert.match(memo, /<div class="txp-big">\d+[mhd] ago<\/div>/);
  assert.match(memo, /Friday, /);
  // Kinds of action.
  assert.match(memo, /1 kind<\/div>/);
  assert.match(memo, /<div class="txp-big">5 <small>actions<\/small><\/div>/);
  assert.match(memo, /<span>Payment<\/span><span>5<\/span>/);
  assert.match(swap, /<span>Swap on Aquarius<\/span><span>1<\/span>/);
  // Made by: memo and who paid the fee.
  assert.match(memo, /<div class="txp-kv"><span>Memo<button type="button" class="help-tip"[^>]*>\?<\/button><\/span><span>TREAD\/BRAINFROG LP rewards<\/span><\/div>/);
  assert.match(memo, /<div class="txp-kv"><span>Fee paid by<\/span><span>the same wallet<\/span><\/div>/);
  // No most-offered known: no bar.
  const unknown = P.transactionPageHtml(view("memo", { maxFee: null }));
  assert.doesNotMatch(unknown, /offered|of that/);
});

test("actions numbered, wallets with a picture and a copy button", () => {
  const out = P.transactionPageHtml(view("memo"));
  for (let i = 1; i <= 5; i++) assert.match(out, new RegExp(`<span class="txp-num">${i}</span>`));
  const rows = out.match(/<div class="txp-wallet-row">.*?<\/button><\/div>/g) || [];
  assert.equal(rows.length, 6);
  for (const r of rows) {
    const a = r.match(/href="#\/account\/(G[A-Z2-7]{55})"/)[1];
    assert.match(r, new RegExp(`<svg class="txp-avatar".*<a href="#/account/${a}">${a}</a>.*data-copy="${a}"`));
  }
});

test("the caution box has its warning icon beside the text", () => {
  const out = P.txWarningsHtml({ warnings: [{ kind: "memo-link", link: "x.app" }], lookalikeCheck: "none", directoryCheck: "done" });
  assert.match(out, /<div class="tx-page-caution">\s*<span class="txp-caution-icon"><svg[^]*?<\/svg><\/span>\s*<div class="txp-caution-body">/);
});

test("the balance changes card says how many wallets got and sent something", () => {
  const list = [
    { account: TX.memo.tx.source_account, changes: [{ asset: "XLM", asset_id: "native", amount: "-0.0129800" }], fee: "0.0009800" },
    { account: TX.swap.tx.source_account, changes: [{ asset: "EURC", asset_id: "X", amount: "-100.0000000" }, { asset: "USDC", asset_id: "Y", amount: "110.9094631" }], fee: null },
    { account: TX.bump.tx.source_account, changes: [{ asset: "XLM", asset_id: "native", amount: "0.0010000" }], fee: null },
  ];
  assert.match(P.balanceSummaryHtml({ balanceChanges: list }), /What each wallet gained or lost, fees included · 2 received · 2 sent/);
});

test("copy buttons work from one listener; the page's CSS has no phone rules of its own", () => {
  assert.match(html, /document\.addEventListener\("click", \(e\) => \{\n      const button = e\.target && e\.target\.closest \? e\.target\.closest\("\[data-copy\]"\) : null;/);
  assert.match(html, /navigator\.clipboard\.writeText\(button\.getAttribute\("data-copy"\)\)/);
  const css = html.slice(html.indexOf("/* ── A transaction, by its hash (#/tx/<hash>)"), html.indexOf(".tx-page-flagged {"));
  assert.ok(css.length > 1000);
  assert.doesNotMatch(css, /@media/, "the cards wrap by themselves");
});
