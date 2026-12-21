// The transaction page's caution box (lib/tx-warnings.js): tiny payments, a
// web address in the memo, and look-alike addresses (address poisoning).
// fixtures/tx-warnings.json holds two real mainnet transactions, trimmed to
// the fields the checks read: a spray of 0.001 XLM to 98 wallets with a web
// address as its memo, and a 0.0001 XLM payment from a look-alike of an
// address its recipient had paid, with both wallets' latest payments.

const { request } = require("./helpers");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { txWarnings, historiesNeeded, memoLink, paymentsIn, MAX_LOOKALIKE_WALLETS } = require("../lib/tx-warnings");
const { app, __setTestDeps } = require("../server.js");

const F = require("./fixtures/tx-warnings.json");
const POISONER = F.poison.ops[0].from;
const VICTIM = F.poison.ops[0].to;
const histories = (obj) => new Map(Object.entries(obj));
const check = (k, opts = {}) => txWarnings({ hash: F[k].tx.hash, memoType: F[k].tx.memo_type, memo: F[k].tx.memo }, F[k].ops, opts);

// Made-up addresses: PAID and LOOK share their last 4 characters.
const ME = "GMEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAME";
const PAID = "GPAIDAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA2QBH";
const LOOK = "GLOOKAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA2QBH";
const OTHER = "GOTHERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWXYZ";
const pay = (from, to, amount = "5.0000000", extra = {}) => ({ id: String(Math.random()).slice(2), type: "payment", source_account: from, from, to, amount, asset_type: "native", transaction_hash: "t1", ...extra });

test("a web address in a text memo", () => {
  assert.equal(memoLink("text", F.spray.tx.memo), "x402stellar.vercel.app");
  for (const [memo, link] of [
    ["Visit https://claim-xlm.com now", "https://claim-xlm.com"],
    ["www.free-xlm.org/airdrop", "www.free-xlm.org/airdrop"],
    ["Join t.me/stellarbonus", "t.me/stellarbonus"],
    ["airdrop at stellar-bonus.finance/claim today", "stellar-bonus.finance/claim"],
    ["CLAIM.XLM-GIFT.COM", "CLAIM.XLM-GIFT.COM"],
  ]) assert.equal(memoLink("text", memo), link, memo);
  for (const memo of ["TREAD/BRAINFROG LP rewards", "Melting", "INV.2024", "john.doe", "740251", "1.5 XLM refund", "v2.1 upgrade", ""]) {
    assert.equal(memoLink("text", memo), null, memo);
  }
  assert.equal(memoLink("hash", "x402stellar.vercel.app"), null, "only text memos");
  assert.equal(memoLink("none", null), null);
});

test("a spray of tiny payments to 98 wallets: tiny payments and the memo's link; too many wallets for look-alikes", () => {
  assert.equal(paymentsIn(F.spray.ops).length, 98);
  assert.deepEqual(historiesNeeded(F.spray.ops), [], `more than ${MAX_LOOKALIKE_WALLETS} wallets paid: no history read`);
  const r = check("spray");
  assert.equal(r.lookalikeCheck, "none");
  assert.deepEqual(r.warnings, [
    { kind: "dust", payments: 98, wallets: 98, to: null, amounts: ["0.0010000"] },
    { kind: "memo-link", link: "x402stellar.vercel.app" },
  ]);
});

test("address poisoning: 0.0001 XLM from a look-alike of an address its recipient paid", () => {
  assert.deepEqual(historiesNeeded(F.poison.ops).sort(), [POISONER, VICTIM].sort());
  const r = check("poison", { histories: histories(F.poison.histories) });
  assert.equal(r.lookalikeCheck, "done");
  assert.equal(r.warnings.length, 2);
  assert.deepEqual(r.warnings[0], { kind: "dust", payments: 1, wallets: 1, to: VICTIM, amounts: ["0.0001000"] });
  const w = r.warnings[1];
  assert.deepEqual([w.kind, w.from, w.to], ["lookalike-in", POISONER, VICTIM]);
  assert.ok(w.lookalikeOf !== POISONER && w.lookalikeOf.slice(-4) === POISONER.slice(-4), "the paid address it copies");
  assert.ok(F.poison.histories[VICTIM].some((op) => op.from === VICTIM && op.to === w.lookalikeOf), "which the recipient did pay");

  // A history that couldn't be read: no look-alike warning from it, and it says so.
  const half = check("poison", { histories: histories({ [POISONER]: F.poison.histories[POISONER], [VICTIM]: null }) });
  assert.equal(half.lookalikeCheck, "failed");
  assert.deepEqual(half.warnings.map((x) => x.kind), ["dust"]);
  assert.equal(check("poison").lookalikeCheck, "failed", "histories not given");
});

test("look-alikes both ways, and what isn't one", () => {
  const tx = { hash: "t1", memoType: "none", memo: null };
  const paidBefore = [pay(ME, PAID, "100.0000000", { transaction_hash: "t0" })];
  // In: LOOK pays ME, who has paid PAID.
  let r = txWarnings(tx, [pay(LOOK, ME, "1.0000000")], { histories: histories({ [ME]: paidBefore, [LOOK]: [] }) });
  assert.deepEqual(r.warnings, [{ kind: "lookalike-in", from: LOOK, to: ME, lookalikeOf: PAID }]);
  // Not when ME has paid LOOK itself: a real counterparty.
  r = txWarnings(tx, [pay(LOOK, ME, "1.0000000")], { histories: histories({ [ME]: [...paidBefore, pay(ME, LOOK, "3.0000000", { transaction_hash: "t0" })], [LOOK]: [] }) });
  assert.deepEqual(r.warnings, []);
  // Out: ME pays LOOK, having paid PAID before. The history holding this very payment doesn't make LOOK "paid before".
  const thisPayment = pay(ME, LOOK, "500.0000000");
  r = txWarnings(tx, [thisPayment], { histories: histories({ [ME]: [thisPayment, ...paidBefore], [LOOK]: [] }) });
  assert.deepEqual(r.warnings, [{ kind: "lookalike-out", from: ME, to: LOOK, lookalikeOf: PAID }]);
  assert.equal(r.lookalikeCheck, "done");
  // Not when ME has paid LOOK before too: then it's a known payee.
  r = txWarnings(tx, [pay(ME, LOOK, "500.0000000")], { histories: histories({ [ME]: [pay(ME, LOOK, "9.0000000", { transaction_hash: "t0" }), ...paidBefore], [LOOK]: [] }) });
  assert.deepEqual(r.warnings, []);
  // Funding a new wallet counts as paying it; first 5 characters alike count too.
  const PREFIX = "GPAIDBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBZZZZ";
  r = txWarnings(tx, [{ id: "9", type: "create_account", source_account: ME, funder: ME, account: PREFIX, starting_balance: "2.0000000", transaction_hash: "t1" }], { histories: histories({ [ME]: paidBefore, [PREFIX]: [] }) });
  assert.deepEqual(r.warnings, [{ kind: "lookalike-out", from: ME, to: PREFIX, lookalikeOf: PAID }]);
  // Nothing alike: nothing said.
  r = txWarnings(tx, [pay(ME, OTHER)], { histories: histories({ [ME]: paidBefore, [OTHER]: [] }) });
  assert.deepEqual(r, { warnings: [], lookalikeCheck: "done" });
});

test("tiny payments: XLM only, under the threshold, to another wallet", () => {
  const tx = { hash: "t1", memoType: "none", memo: null };
  const dust = (ops, opts) => txWarnings(tx, ops, opts).warnings.filter((w) => w.kind === "dust");
  assert.equal(dust([pay(ME, OTHER, "0.0100000")]).length, 0, "the threshold itself isn't tiny");
  assert.equal(dust([pay(ME, OTHER, "0.0099999")]).length, 1);
  assert.equal(dust([pay(ME, OTHER, "0.0001000", { asset_type: "credit_alphanum4" })]).length, 0, "other assets aren't counted");
  assert.equal(dust([pay(ME, ME, "0.0001000")]).length, 0, "to itself");
  assert.equal(dust([pay(ME, OTHER, "0.5000000")], { dustBelowXLM: 1 }).length, 1, "the Transactions tab's threshold");
  const mixed = dust([pay(ME, OTHER, "0.0010000"), pay(ME, PAID, "0.0020000"), pay(ME, OTHER, "0.0010000")])[0];
  assert.deepEqual(mixed, { kind: "dust", payments: 3, wallets: 2, to: null, amounts: ["0.0010000", "0.0020000"] });
});

// ── The route ───────────────────────────────────────────────────────────────

let read; // account -> records | Error
const asked = [];
__setTestDeps({
  getHorizon: () => ({
    transactions: () => ({ transaction: (h) => ({ call: async () => ({ hash: h, ledger: 1, created_at: "2026-11-10T16:36:17Z", successful: true, source_account: POISONER, fee_account: POISONER, fee_charged: "100", memo_type: F.poison.tx.memo_type, operation_count: 1 }) }) }),
    operations: () => ({
      forTransaction: () => ({ limit: () => ({ call: async () => ({ records: F.poison.ops }) }) }),
      forAccount: (a) => ({ order: (o) => ({ limit: (n) => ({ call: async () => { asked.push([a, o, n]); const r = read[a]; if (r instanceof Error) throw r; return { records: r }; } }) }) }),
    }),
  }),
});

test("GET /api/v1/tx/:hash gives the warnings, reading each wallet's latest 200 operations", async () => {
  read = F.poison.histories;
  const res = await request(app, "GET", `/api/v1/tx/${F.poison.tx.hash}`);
  assert.equal(res.status, 200, res.raw);
  assert.deepEqual(asked.map((a) => a[0]).sort(), [POISONER, VICTIM].sort());
  assert.ok(asked.every(([, o, n]) => o === "desc" && n === 200));
  assert.deepEqual(res.body.warnings.map((w) => w.kind), ["dust", "lookalike-in"]);
  assert.equal(res.body.lookalikeCheck, "done");
  assert.equal(res.body.dustBelowXLM, 0.01);
  assert.equal(res.headers["cache-control"], "public, max-age=3600");

  // A wallet Horizon doesn't have has no history; one it can't read now: checked again soon.
  read = { [POISONER]: Object.assign(new Error("Not Found"), { response: { status: 404 } }), [VICTIM]: F.poison.histories[VICTIM] };
  const gone = await request(app, "GET", `/api/v1/tx/${F.poison.tx.hash}`);
  assert.equal(gone.body.lookalikeCheck, "done");
  assert.equal(gone.headers["cache-control"], "public, max-age=3600");
  read = { [POISONER]: [], [VICTIM]: new Error("socket hang up") };
  const down = await request(app, "GET", `/api/v1/tx/${F.poison.tx.hash}`);
  assert.equal(down.status, 200, "the page still loads");
  assert.equal(down.body.lookalikeCheck, "failed");
  assert.deepEqual(down.body.warnings.map((w) => w.kind), ["dust"]);
  assert.equal(down.headers["cache-control"], "public, max-age=60");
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
const box = new Function("escapeHtml", `${["shortenAddr", "txIcon", "walletAvatar", "walletChip", "txWarningsHtml"].map(lift).join("\n")}\nreturn txWarningsHtml;`)(escapeHtml);
const items = (out) => (out.match(/<li>.*?<\/li>/gs) || []).map((li) => li.replace(/<[^>]+>/g, ""));

test("the caution box", () => {
  assert.equal(box({ warnings: [], lookalikeCheck: "done" }), "", "nothing found: no box");
  assert.equal(box({}), "");

  const spray = box({ ...check("spray"), dustBelowXLM: 0.01 });
  assert.match(spray, /<span class="tx-page-caution-badge">Caution<\/span> This transaction looks like spam/);
  assert.deepEqual(items(spray), [
    "Tiny payments. It sends 0.001 XLM to each of 98 wallets. Spammers send amounts under 0.01 XLM to get into wallets' histories.",
    "Web address in the memo. The memo contains x402stellar.vercel.app. Links in memos are a common way to phish.",
  ]);
  assert.match(spray, /What to do:<\/strong> Don't open links from memos, copy addresses only from a source you trust and never share a secret key\./);
  assert.match(spray, /not who sent it or why/);

  const poison = box({ ...check("poison", { histories: histories(F.poison.histories) }), dustBelowXLM: 0.01 });
  const [tiny, look] = items(poison);
  assert.equal(tiny, `Tiny payment. It sends 0.0001 XLM to ${VICTIM.slice(0, 6)}...${VICTIM.slice(-4)}. Spammers send amounts under 0.01 XLM to get into wallets' histories.`);
  assert.match(look, new RegExp(`^Look-alike sender\\. ${POISONER.slice(0, 6)}\\.\\.\\.${POISONER.slice(-4)} looks like G[A-Z2-7]{5}\\.\\.\\.${POISONER.slice(-4)}, an address ${VICTIM.slice(0, 6)}\\.\\.\\.${VICTIM.slice(-4)} has paid\\.`));
  assert.match(poison, new RegExp(`<a href="#/account/${POISONER}" title="${POISONER}">`), "each address a link to its wallet, full address on hover");
  assert.match(poison, /What to do:<\/strong> Copy addresses only from a source you trust and never share a secret key\./);

  const out = box({ warnings: [{ kind: "lookalike-out", from: ME, to: LOOK, lookalikeOf: PAID }], lookalikeCheck: "done", dustBelowXLM: 0.01 });
  assert.match(out, /Caution<\/span> Check where this payment went/, "paying a look-alike isn't spam, but worth a look");
  assert.deepEqual(items(out), ["Paid a look-alike. GLOOKA...2QBH looks like GPAIDA...2QBH, which GMEAAA...AAME has also paid. Check this was the address meant."]);

  // Escaped: a memo's link is text from the chain.
  const evil = box({ warnings: [{ kind: "memo-link", link: 'evil.com/"><img src=x onerror=alert(1)>' }], lookalikeCheck: "none" });
  assert.ok(!/<img/.test(evil));
  assert.match(evil, /evil\.com\/&quot;&gt;&lt;img/);

  // The look-alike check couldn't run: said, with or without other warnings.
  assert.equal(box({ warnings: [], lookalikeCheck: "failed" }), `<div class="tx-page-caution quiet"><div class="tx-page-caution-small">Couldn't read the wallets' histories just now, so look-alike addresses weren't checked.</div></div>`);
  assert.match(box({ warnings: [{ kind: "dust", payments: 1, wallets: 1, to: ME, amounts: ["0.0001000"] }], lookalikeCheck: "failed" }), /look-alike addresses weren't checked/);
});

test("the box sits under the transaction's title, before its cards", () => {
  const at = html.indexOf("${txWarningsHtml(t)}");
  assert.ok(at > html.indexOf('<span class="tx-page-hash">') && at < html.indexOf('<div class="txp-row">'));
});
