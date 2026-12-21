// Searching a transaction hash: the search box opens #/tx/<hash>, the page
// reads GET /api/v1/tx/:hash (lib/tx-view.js) and shows when, whether it went
// through, who made it and paid the fee, the memo, each operation in a
// sentence, and the wallets it names. The four transactions in
// fixtures/tx-pages.json are real mainnet ones, as Horizon sent them (links
// and XDR left out): an Aquarius swap, a payout of five payments with a text
// memo, a contract call whose fee another wallet paid (a fee bump), and a
// failed path payment.

const { request } = require("./helpers");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const WalletUrl = require("../public/wallet-url");
const { txView, txHash, xlmFromStroops } = require("../lib/tx-view");
const { describe } = require("../lib/describe");
const { app, __setTestDeps } = require("../server.js");

const TX = require("./fixtures/tx-pages.json");
const HASH = TX.memo.tx.hash;

// ── The address bar ─────────────────────────────────────────────────────────

test("#/tx/<hash> in the address bar, and Back from a transaction", () => {
  assert.equal(WalletUrl.hashForTx(`  ${HASH.toUpperCase()} `), `#/tx/${HASH}`);
  assert.equal(WalletUrl.txFromHash(`#/tx/${HASH.toUpperCase()}`), HASH);
  for (const bad of [HASH.slice(1), HASH + "0", "g".repeat(64), `${HASH} x`, "", null]) {
    assert.equal(WalletUrl.hashForTx(bad), null, String(bad));
    assert.equal(WalletUrl.txFromHash(`#/tx/${bad}`), null, String(bad));
  }
  assert.equal(WalletUrl.txFromHash(`#/account/${HASH}`), null);
  // A wallet address isn't a hash, and the other way round.
  assert.equal(WalletUrl.hashForTx(TX.memo.tx.source_account), null);
  assert.equal(WalletUrl.hashForAccount(HASH), null);
  // Leaving a transaction for a page tab adds a history entry, as leaving a wallet does.
  assert.equal(WalletUrl.historyAction(`#/tx/${HASH}`, "#/rwas"), "push");
  assert.equal(WalletUrl.historyAction("#/defi", "#/rwas"), "replace");
  assert.equal(WalletUrl.historyAction(`#/tx/${HASH}`, `#/tx/${HASH}`), "none");
});

// ── lib/tx-view.js ──────────────────────────────────────────────────────────

const view = (k) => txView(TX[k].tx, TX[k].ops, {
  recordOf: (op) => ({ id: op.id, type: op.type }),
  describeOp: (op, address) => describe(op, { address, lookalikeOf: null, dustBelowXLM: 0.01 }),
});

test("a transaction's view: facts, each operation's sentence, the wallets it names", () => {
  assert.equal(txHash(HASH.toUpperCase()), HASH);
  assert.equal(txHash("nope"), null);
  assert.equal(xlmFromStroops("100"), "0.0000100");
  assert.equal(xlmFromStroops("65657"), "0.0065657");
  assert.equal(xlmFromStroops("123456789012"), "12345.6789012");

  const m = view("memo");
  assert.equal(m.hash, HASH);
  assert.equal(m.ledger, 66062242);
  assert.equal(m.successful, true);
  assert.equal(m.feeCharged, "0.0000500");
  assert.equal(m.feeAccount, null, "the wallet that made it paid its own fee");
  assert.deepEqual([m.memoType, m.memo], ["text", "TREAD/BRAINFROG LP rewards"]);
  assert.equal(m.operations.length, 5);
  assert.equal(m.operations[0].description, "Sent 0.00244 TREAD to GC5BIF...LPIR", "from the point of view of the wallet that made it");
  assert.equal(m.operations[0].source, m.sourceAccount);
  // The one that made it first, then the payees; TREAD's issuer isn't a party.
  assert.equal(m.accounts.length, 6);
  assert.equal(m.accounts[0], m.sourceAccount);
  assert.ok(!m.accounts.includes(TX.memo.ops[0].asset_issuer));

  const s = view("swap");
  assert.equal(s.operations[0].description, "Swapped 100 EURC for 110.91 USDC on Aquarius");
  assert.equal(s.operations[0].protocol, "Aquarius");
  assert.deepEqual(s.accounts, [s.sourceAccount], "the router and pools are contracts, not wallets");

  const b = view("bump");
  assert.equal(b.feeAccount, TX.bump.tx.fee_account, "a fee bump: another wallet paid the fee");
  assert.notEqual(b.feeAccount, b.sourceAccount);
  assert.equal(b.feeCharged, "0.0065657");
  assert.deepEqual(b.accounts.slice(0, 2), [b.sourceAccount, b.feeAccount]);

  const f = view("failed");
  assert.equal(f.successful, false);
  assert.notEqual(f.operations[0].source, f.sourceAccount, "an operation another wallet made, inside this transaction");
  assert.equal(f.operations[0].source, TX.failed.ops[0].source_account);
  assert.equal(f.operations[0].description, "Swapped 0.536 XLM for 0 yXLM", "described from that wallet's point of view");
});

test("memos: hash and return memos as hex; operations without their own source; the SDK's ledger_attr", () => {
  const base = { ...TX.swap.tx };
  const hex = "ab".repeat(32);
  const hashMemo = txView({ ...base, memo_type: "hash", memo: Buffer.from(hex, "hex").toString("base64") }, [], { recordOf: () => ({}), describeOp: () => ({}) });
  assert.deepEqual([hashMemo.memoType, hashMemo.memo], ["hash", hex]);
  const idMemo = txView({ ...base, memo_type: "id", memo: "18446744073709551615" }, [], { recordOf: () => ({}), describeOp: () => ({}) });
  assert.equal(idMemo.memo, "18446744073709551615", "a 64-bit id, kept as text");
  const sdk = { ...base, ledger: () => {}, ledger_attr: 123 };
  assert.equal(txView(sdk, [], { recordOf: () => ({}), describeOp: () => ({}) }).ledger, 123);
  const seen = [];
  txView(base, [{ id: "1", type: "bump_sequence" }], { recordOf: () => ({}), describeOp: (op, a) => { seen.push(a); return {}; } });
  assert.deepEqual(seen, [base.source_account]);
  // A contract call names wallets only in what it moved: they count too (contracts don't).
  const paid = "GDSS4AQCDL7DF5FJO5RWNZUDTGIXFQNQW673CHXEPVH7HEBTCEA6WVOQ";
  const call = { id: "2", type: "invoke_host_function", source_account: base.source_account, asset_balance_changes: [{ from: "CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK", to: paid, asset_type: "native", amount: "1.0000000" }] };
  assert.deepEqual(txView(base, [call], { recordOf: () => ({}), describeOp: () => ({}) }).accounts, [base.source_account, paid]);
});

// ── GET /api/v1/tx/:hash ────────────────────────────────────────────────────

let horizon; // hash -> { tx, ops } | Error
const asked = [];
__setTestDeps({
  getHorizon: () => ({
    // The transaction's effects, for the balance changes (test/tx-balances.test.js): none here.
    effects: () => ({ forTransaction: () => ({ limit: () => ({ call: async () => ({ records: [] }) }) }) }),
    transactions: () => ({ transaction: (h) => ({ call: async () => { asked.push(["tx", h]); const t = horizon[h]; if (t instanceof Error) throw t; return t.tx; } }) }),
    operations: () => ({
      forTransaction: (h) => ({ limit: (n) => ({ call: async () => { asked.push(["ops", h, n]); const t = horizon[h]; if (t instanceof Error) throw t; return { records: t.ops }; } }) }),
      // The wallets' latest operations, for look-alike warnings (test/tx-warnings.test.js): none here.
      forAccount: () => ({ order: () => ({ limit: () => ({ call: async () => ({ records: [] }) }) }) }),
    }),
  }),
});
const notFound = () => Object.assign(new Error("Not Found"), { response: { status: 404 } });

test("GET /api/v1/tx/:hash", async () => {
  horizon = { [HASH]: TX.memo, [TX.failed.tx.hash]: TX.failed, ["0".repeat(64)]: notFound(), ["1".repeat(64)]: new Error("socket hang up") };
  const ok = await request(app, "GET", `/api/v1/tx/${HASH.toUpperCase()}`);
  assert.equal(ok.status, 200, ok.raw);
  assert.deepEqual(asked, [["tx", HASH], ["ops", HASH, 200]], "Horizon asked in lower case; all of a transaction's operations fit one page");
  assert.equal(ok.headers["cache-control"], "public, max-age=3600");
  assert.equal(ok.body.operations[0].description, "Sent 0.00244 TREAD to GC5BIF...LPIR");
  assert.equal(ok.body.operations[0].type, "payment", "the Transactions tab's own record fields");
  assert.equal(ok.body.operations[0].assetCode, "TREAD");
  assert.equal(ok.body.operations[0].descriptionRule, "send");
  assert.equal(ok.body.accounts.length, 6);

  const failed = await request(app, "GET", `/api/v1/tx/${TX.failed.tx.hash}`);
  assert.equal(failed.body.successful, false);

  const missing = await request(app, "GET", `/api/v1/tx/${"0".repeat(64)}`);
  assert.equal(missing.status, 404);
  assert.equal(missing.body.notFound, true);
  assert.match(missing.body.error, /No transaction with this hash in Horizon's history/);

  const down = await request(app, "GET", `/api/v1/tx/${"1".repeat(64)}`);
  assert.equal(down.status, 502);
  assert.doesNotMatch(down.body.error, /socket/, "Horizon's own error isn't passed on");

  asked.length = 0;
  for (const bad of [HASH.slice(1), "g".repeat(64), "G".repeat(56)]) {
    const r = await request(app, "GET", `/api/v1/tx/${bad}`);
    assert.equal(r.status, 400, bad);
    assert.match(r.body.error, /Not a transaction hash/);
  }
  assert.deepEqual(asked, [], "nothing asked for a bad hash");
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

/** The page's search and transaction functions, with a fake fetch, address bar and #app. */
function page({ answer, input = "", hash = "" } = {}) {
  const alsoLifted = ["balanceSummaryHtml"];
  const env = { calls: [], pushed: [], app: { innerHTML: "" }, input: { value: input }, location: { hash, pathname: "/", search: "" }, epoch: 0 };
  const fns = ["loadPortfolio", "showTransactionFromHash", "loadTransaction", "transactionPageHtml", "txWarningsHtml", "nameWalletLinks", "pageFromHash", "shortenAddr", "timeAgo", "contractCallText", "txIcon", "walletAvatar", "walletChip", "txKind", "txHeadline"];
  const p = new Function("env", `
    const { API_BASE, escapeHtml, WalletUrl, PlainWords, location } = env;
    let currentPage = "rwas";
    const FEATURES = {};
    const document = {
      getElementById: (id) => (id === "app" ? env.app : env.input),
      querySelectorAll: () => [],
    };
    const history = { pushState: (s, t, url) => { env.pushed.push(url); location.hash = url.slice(url.indexOf("#")); } };
    const fetch = async (url) => { env.calls.push(url); const [status, body] = env.answer(); if (status === 0) throw new Error("offline"); return { ok: status < 300, status, json: async () => body }; };
    const claimRender = () => ++env.epoch;
    const renderSuperseded = (t) => t !== env.epoch;
    ${[...fns, ...alsoLifted].map(lift).join("\n")}
    return { loadPortfolio, showTransactionFromHash, loadTransaction, transactionPageHtml, pageFromHash, page: () => currentPage };
  `)(Object.assign(env, { API_BASE: "", escapeHtml, WalletUrl, PlainWords: require("../public/plain-words"), answer }));
  return { ...p, env };
}
const ok = (body) => () => [200, body];
const served = (k) => JSON.parse(JSON.stringify(txView(TX[k].tx, TX[k].ops, {
  recordOf: (op) => ({ id: op.id, type: op.type, ...(op.type === "invoke_host_function" && { contractId: "CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK", contractFunction: "swap_chained", transfers: [] }) }),
  describeOp: (op, address) => describe(op, { address, lookalikeOf: null, dustBelowXLM: 0.01 }),
})));

test("the search box: a hash opens the transaction's page; anything else is looked up as a wallet", async () => {
  const p = page({ answer: ok(served("memo")), input: `  ${HASH.toUpperCase()}  ` });
  await p.loadPortfolio();
  assert.deepEqual(p.env.calls, [`/api/v1/tx/${HASH}`]);
  assert.deepEqual(p.env.pushed, [`/#/tx/${HASH}`], "in the address bar");
  const out = p.env.app.innerHTML;
  assert.match(out, /5 payments <span class="tx-page-status ok"><i><\/i>Successful<\/span>/);
  assert.match(out, /Sent 0\.00244 TREAD to GC5BIF\.\.\.LPIR/);
  assert.match(out, />0\.00005 <small>XLM<\/small></, "the fee, trailing zeros dropped");
  assert.match(out, />TREAD\/BRAINFROG LP rewards</);
  assert.match(out, /5 actions/);
  assert.equal((out.match(/<a href="#\/account\/G[A-Z2-7]{55}">G[A-Z2-7]{55}<\/a>/g) || []).length, 6, "each wallet a link to its page");
  assert.match(out, /<span class="txp-chip">made it<\/span>/);
  assert.match(out, new RegExp(`href="https://stellar.expert/explorer/public/tx/${HASH}" target="_blank" rel="noopener noreferrer"`));
  assert.doesNotMatch(out, /tx-page-note/, "no failure note");

  // Opened from the address bar (a link, a refresh, Back): no new history entry.
  const again = page({ answer: ok(served("memo")), hash: `#/tx/${HASH}` });
  assert.deepEqual(again.pageFromHash(), { page: "tx", hash: HASH });
  await again.showTransactionFromHash(HASH);
  assert.deepEqual(again.env.pushed, []);
  assert.equal(again.env.input.value, HASH, "the hash stays in the search box");
  assert.equal(again.page(), "portfolio");

  // 63 characters, or a wallet address: not a transaction.
  for (const input of [HASH.slice(1), TX.memo.tx.source_account]) {
    const w = page({ answer: () => [400, { error: "Invalid Stellar address" }], input });
    await w.loadPortfolio().catch(() => {});
    assert.ok(!w.env.calls.some((u) => u.includes("/api/v1/tx/")), input);
  }
});

test("the page: a fee bump, a failed transaction, a contract call, escaping, and when it can't load", async () => {
  const b = page({ answer: ok(served("bump")) });
  await b.loadTransaction(TX.bump.tx.hash);
  assert.match(b.env.app.innerHTML, /0\.0065657 <small>XLM<\/small>/);
  assert.match(b.env.app.innerHTML, /Paid by <span class="txp-wallet"><svg.*?<\/svg><a href="#\/account\/G[A-Z2-7]{55}"/s);
  assert.match(b.env.app.innerHTML, /<span class="txp-chip">paid the fee<\/span>/);
  assert.match(b.env.app.innerHTML, /Called <strong>swap_chained<\/strong> on/, "a contract call names its function");

  const f = page({ answer: ok(served("failed")) });
  await f.loadTransaction(TX.failed.tx.hash);
  assert.match(f.env.app.innerHTML, /tx-page-status failed"><i><\/i>Failed/);
  assert.match(f.env.app.innerHTML, /It failed, so none of its actions took effect\. Only the fee was paid\./);
  assert.match(f.env.app.innerHTML, /class="tx-page-op failed"/);
  assert.match(f.env.app.innerHTML, /<span>by <span class="txp-wallet"><svg/, "an operation another wallet made says whose");

  // Text from the chain is escaped: the memo, a sentence, a hash memo's type.
  const evil = { ...served("memo"), memo: '<img src=x onerror=alert(1)>', operations: [{ ...served("memo").operations[0], description: "<b>x</b>", type: "payment<script>" }] };
  const e = page({ answer: ok(evil) });
  await e.loadTransaction(HASH);
  assert.ok(!/<img|<b>x|<script>/.test(e.env.app.innerHTML), "nothing from the chain becomes HTML");
  assert.match(e.env.app.innerHTML, /&lt;img src=x onerror=alert\(1\)&gt;/);
  const hashMemo = page({ answer: ok({ ...served("swap"), memoType: "hash", memo: "ab".repeat(32) }) });
  await hashMemo.loadTransaction(TX.swap.tx.hash);
  assert.match(hashMemo.env.app.innerHTML, /(ab){32} <span class="tx-page-none">\(a code\)<\/span>/);
  const oddMemo = page({ answer: ok({ ...served("swap"), memoType: "<i>new", memo: "1" }) });
  await oddMemo.loadTransaction(TX.swap.tx.hash);
  assert.match(oddMemo.env.app.innerHTML, /1 <span class="tx-page-none">\(&lt;i&gt;new memo\)<\/span>/, "a kind it doesn't know, escaped");
  const none = page({ answer: ok(served("swap")) });
  await none.loadTransaction(TX.swap.tx.hash);
  assert.match(none.env.app.innerHTML, /<div class="txp-kv"><span>Memo<button type="button" class="help-tip"[^>]*>\?<\/button><\/span><span><span class="tx-page-none">None<\/span><\/span><\/div>/);

  // Not in Horizon's history: say so, and link stellar.expert.
  const missing = page({ answer: () => [404, { error: "No transaction with this hash in Horizon's history (it keeps about 13 months).", notFound: true }] });
  await missing.loadTransaction("0".repeat(64));
  assert.match(missing.env.app.innerHTML, /error-banner">No transaction with this hash/);
  assert.match(missing.env.app.innerHTML, /Older transactions are on <a href="https:\/\/stellar.expert\/explorer\/public\/tx\/0{64}"/);
  // Horizon down, the rate limit, no network: the reason, and no stellar.expert hint.
  const down = page({ answer: () => [502, { error: "Couldn't read this transaction from Horizon just now. Try again in a minute." }] });
  await down.loadTransaction(HASH);
  assert.match(down.env.app.innerHTML, /Couldn&#39;t read this transaction from Horizon just now/);
  assert.match(down.env.app.innerHTML, /Check the hash and try again/);
  const offline = page({ answer: () => [0] });
  await offline.loadTransaction(HASH);
  assert.match(offline.env.app.innerHTML, /Couldn&#39;t load this transaction\./);

  // Something else was opened meanwhile: the late answer doesn't replace it.
  const late = page({ answer: ok(served("memo")) });
  const pending = late.loadTransaction(HASH);
  late.env.epoch++;
  late.env.app.innerHTML = "another page";
  await pending;
  assert.equal(late.env.app.innerHTML, "another page");
});

test("the search box says it takes a hash", () => {
  assert.match(html, /<input type="text" id="addressInput" placeholder="Address \(G\.\.\.\) or transaction hash" spellcheck="false" \/>/);
});
