// A wallet's balances at a past moment: today's balances, counted back
// through every balance change after it (the history file's running
// balance), reading the history back to that moment only.
//
// lib/history-export.js balancesAt and balancesFrom, the route
// GET /api/v1/account/:address/balances-at, and the Tokens tab's
// "Balances at" bar (its functions lifted from index.html).

const { request } = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const StellarSdk = require("@stellar/stellar-sdk");
const H = require("../lib/history-export");

const ME = "GCTSFIICPYZW2R6HWA25IWDHQYSFBJJUAXVYHGUQ7K64G54ZQ6OOJUF6";
const BOB = "GDQCD6CECHJZRSX5LYRM4LAQ3HVK7WOPV2NO5KC7NFJTXB5CF3BIWMOG";
const USDC_ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const EURC_ISSUER = "GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2";
const USDC = { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC_ISSUER };
const EURC = { asset_type: "credit_alphanum4", asset_code: "EURC", asset_issuer: EURC_ISSUER };
const XLM = { asset_type: "native" };
const credited = (amount, asset) => ({ type: "account_credited", amount, ...asset });
const debited = (amount, asset) => ({ type: "account_debited", amount, ...asset });

// ── A fake account history (as test/history-export.test.js builds one) ──────
// Transaction n closes at minute n of 2026-01-01 (UTC).
const START = Date.UTC(2026, 0, 1);
const minute = (n) => START + n * 60_000;
function history() {
  let ledger = 60_000_000n;
  const h = { effects: [], operations: [], transactions: [], calls: 0 };
  h.tx = ({ feeAccount = ME, source = ME, fee = 100, ops = [] } = {}) => {
    ledger++;
    const txId = ledger << 32n | 1n << 12n;
    const created_at = new Date(START + Number(ledger - 60_000_000n) * 60_000).toISOString().replace(".000", "");
    const hash = txId.toString(16).padStart(64, "0");
    h.transactions.push({ id: hash, hash, paging_token: String(txId), created_at, source_account: source, fee_account: feeAccount, fee_charged: String(fee), successful: true, memo_type: "none" });
    ops.forEach(({ op, effects = [] }, i) => {
      const opId = String(txId + BigInt(i + 1));
      h.operations.push({ id: opId, paging_token: opId, transaction_hash: hash, created_at, source_account: source, ...op });
      effects.forEach((e, j) => h.effects.push({ paging_token: `${opId}-${j + 1}`, account: ME, created_at, ...e }));
    });
    return Number(ledger);
  };
  h.page = (kind, cursor) => {
    h.calls++;
    const key = (r) => (kind === "effects" ? r.paging_token.split("-").map(BigInt) : [BigInt(r.paging_token), 0n]);
    const all = [...h[kind]].sort((a, b) => {
      const [x, y] = [key(a), key(b)];
      return x[0] !== y[0] ? (x[0] > y[0] ? -1 : 1) : x[1] > y[1] ? -1 : x[1] < y[1] ? 1 : 0;
    });
    const start = cursor ? all.findIndex((r) => r.paging_token === cursor) + 1 : 0;
    return all.slice(start, start + H.PAGE_SIZE);
  };
  return h;
}
const account = (ledger, balances) => () => ({ last_modified_ledger: ledger, balances });
const native = (balance) => ({ asset_type: "native", balance });
const trust = (asset, balance, ledger) => ({ ...asset, balance, last_modified_ledger: ledger });
const pay = (h, from, to, amount, asset) => h.tx({
  feeAccount: from, source: from,
  ops: [{ op: { type: "payment", from, to, amount, ...asset }, effects: [to === ME ? credited(amount, asset) : debited(amount, asset)] }],
});
const byAsset = (r) => Object.fromEntries((r.balances || []).map((b) => [b.asset, [b.then, b.now]]));

/** Created with 100 XLM (minute 1), 250 USDC in (2), 5 XLM out (3), 50 USDC out (4). */
function simple() {
  const h = history();
  h.tx({ feeAccount: BOB, source: BOB, ops: [{ op: { type: "create_account", funder: BOB, account: ME, starting_balance: "100.0000000" }, effects: [{ type: "account_created", starting_balance: "100.0000000" }] }] });
  pay(h, BOB, ME, "250.0000000", USDC);
  pay(h, ME, BOB, "5.0000000", XLM);
  const last = pay(h, ME, BOB, "50.0000000", USDC);
  // 100 − 5 − two fees of 0.00001
  return { h, acct: account(last, [native("94.9999800"), trust(USDC, "200.0000000", last)]) };
}

test.beforeEach(() => H._resetForTests());

// ── Counting back ───────────────────────────────────────────────────────────

test("today's balances, less every change after the moment; a change at the moment itself counts as before it", async () => {
  const { h, acct } = simple();
  const at = async (ms) => H.balancesAt(ME, ms, { page: h.page, account: acct });
  assert.deepEqual(byAsset(await at(minute(2.5))), { XLM: ["100.0000000", "94.9999800"], USDC: ["250.0000000", "200.0000000"] });
  assert.deepEqual(byAsset(await at(minute(3))), { XLM: ["94.9999900", "94.9999800"], USDC: ["250.0000000", "200.0000000"] });
  assert.deepEqual(byAsset(await at(minute(3.5))), { XLM: ["94.9999900", "94.9999800"], USDC: ["250.0000000", "200.0000000"] });
  const now = await at(minute(10));
  assert.deepEqual(byAsset(now), { XLM: ["94.9999800", "94.9999800"], USDC: ["200.0000000", "200.0000000"] });
  assert.equal(now.exact, true);
  assert.equal(now.existed, true);
  // Before its creation: it didn't exist.
  const before = await at(minute(0.5));
  assert.deepEqual([before.exact, before.existed, before.balances], [true, false, undefined]);
});

test("the same as the full history file's running balance, reading back only as far as the moment", async () => {
  const h = history();
  h.tx({ feeAccount: BOB, source: BOB, ops: [{ op: { type: "create_account", funder: BOB, account: ME, starting_balance: "10.0000000" }, effects: [{ type: "account_created", starting_balance: "10.0000000" }] }] });
  let last;
  for (let i = 0; i < 600; i++) last = pay(h, BOB, ME, "1.0000000", XLM);
  const acct = account(last, [native("610.0000000")]);
  const full = await H.readHistory(ME, { page: h.page, account: acct });
  // 402.5: the first page of effects ends at transaction 402, just before the
  // moment; it's left out of the rows (it may run onto the next page), so the
  // oldest row is after the moment, but everything after it is in hand.
  for (const m of [450.5, 402.5, 300, 50, 2]) {
    h.calls = 0;
    const r = await H.balancesAt(ME, minute(m), { page: h.page, account: acct });
    assert.deepEqual(r.balances, H.balancesFrom(full, minute(m)).balances, `at minute ${m}`);
    assert.equal(r.balances[0].then, (10 + Math.floor(m) - 1).toFixed(7));
    if (m === 450.5) assert.equal(h.calls, 3, "one page each of effects, transactions and operations, not all four of each");
  }
  // Read back to the moment, but the row limit then cut the oldest rows,
  // some of them after the moment: it can't tell, rather than miscount.
  const cut = await H.balancesAt(ME, minute(402.5), { page: h.page, account: acct, maxRows: 150 });
  assert.deepEqual([cut.exact, cut.reason, cut.limit], [false, "limit", "row limit"]);
});

test("before Horizon's history starts, or past a reading limit: it can't tell, and says why", async () => {
  // No account_created in what Horizon has: its history starts later.
  const h = history();
  pay(h, BOB, ME, "250.0000000", USDC);
  const last = pay(h, ME, BOB, "50.0000000", USDC);
  const acct = account(last, [native("9.9999900"), trust(USDC, "200.0000000", last)]);
  const early = await H.balancesAt(ME, minute(0.5), { page: h.page, account: acct });
  assert.deepEqual(early, { exact: false, reason: "history", limit: null, oldest: "2026-01-01T00:01:00Z", from: "2026-01-01T00:01:00Z" });
  assert.equal((await H.balancesAt(ME, minute(1.5), { page: h.page, account: acct })).exact, true, "after its oldest row it can");

  // A page limit stops it before the moment.
  const { h: big } = (() => {
    const b = history();
    let l;
    for (let i = 0; i < 500; i++) l = pay(b, BOB, ME, "1.0000000", XLM);
    return { h: b, l };
  })();
  const r = await H.balancesAt(ME, minute(10), { page: big.page, account: account(60_000_500, [native("500.0000000")]), maxPages: 1 });
  assert.deepEqual([r.exact, r.reason, r.limit], [false, "limit", "page limit"]);
});

test("an asset gone since, one new since, and one whose balance moved while it was read", async () => {
  const { h } = simple();
  pay(h, BOB, ME, "7.0000000", EURC); //                  minute 5: EURC, new since
  const l = pay(h, ME, BOB, "200.0000000", USDC); //      minute 6: the rest of the USDC sent away,
  const acct = account(l, [native("94.9999700"), trust(EURC, "7.0000000", l)]); // then its trustline removed
  const r = await H.balancesAt(ME, minute(4.5), { page: h.page, account: acct });
  assert.deepEqual(byAsset(r), {
    XLM: ["94.9999800", "94.9999700"], //  a fee since
    USDC: ["200.0000000", "0.0000000"], // not held now
    EURC: ["0.0000000", "7.0000000"], //   not held then
  });
  const early = await H.balancesAt(ME, minute(1.5), { page: h.page, account: acct });
  assert.deepEqual(byAsset(early), { XLM: ["100.0000000", "94.9999700"], EURC: ["0.0000000", "7.0000000"] }, "USDC: nothing then, nothing now: left out");
  // XLM changed in a ledger newer than anything read: its past balance is unknown.
  const moved = await H.balancesAt(ME, minute(4.5), { page: h.page, account: account(l + 5, [native("94.9999700"), trust(EURC, "7.0000000", l)]) });
  assert.deepEqual(byAsset(moved).XLM, ["", "94.9999700"]);
  assert.deepEqual(byAsset(moved).USDC, ["200.0000000", "0.0000000"], "the others still known");
  assert.equal(moved.moved, 1);
  // The same for an asset with no change after the moment: today's balance
  // is newer than what was read, so it isn't taken for then's.
  const quiet = await H.balancesAt(ME, minute(5.5), { page: h.page, account: account(l, [native("94.9999700"), trust(EURC, "7.0000000", l + 5)]) });
  assert.deepEqual(byAsset(quiet).EURC, ["", "7.0000000"]);
});

test("a recent full export is used when it reaches back far enough; at most two wallets are read at once", async () => {
  const { h, acct } = simple();
  await H.exportHistory(ME, { page: h.page, account: acct });
  const fail = () => { throw new Error("not read again"); };
  assert.deepEqual(byAsset(await H.balancesAt(ME, minute(2.5), { page: fail, account: acct })), { XLM: ["100.0000000", "94.9999800"], USDC: ["250.0000000", "200.0000000"] });
  // An export that starts after the account's creation (Horizon's history
  // starts later) reaches back to its oldest row.
  H._resetForTests();
  const late = history();
  pay(late, BOB, ME, "250.0000000", USDC);
  const l2 = pay(late, ME, BOB, "50.0000000", USDC);
  const lateAcct = account(l2, [native("9.9999900"), trust(USDC, "200.0000000", l2)]);
  await H.exportHistory(ME, { page: late.page, account: lateAcct });
  assert.deepEqual(byAsset(await H.balancesAt(ME, minute(1.5), { page: fail, account: lateAcct })).USDC, ["250.0000000", "200.0000000"]);

  H._resetForTests();
  const slow = () => new Promise(() => {});
  const a = H.exportHistory(BOB, { page: slow, timeLimitMs: 30, retryDelayMs: 0 });
  const b = H.exportHistory("GA2", { page: slow, timeLimitMs: 30, retryDelayMs: 0 });
  await assert.rejects(H.balancesAt(ME, minute(2.5), { page: h.page, account: acct }), (e) => e.busy === true);
  await Promise.all([a, b]);
});

// ── The route ───────────────────────────────────────────────────────────────

test("GET /api/v1/account/:address/balances-at", async () => {
  const { h, acct } = simple();
  const builder = (kind) => {
    const q = { cursor: null };
    const b = {};
    for (const m of ["forAccount", "order", "limit", "includeFailed"]) b[m] = () => b;
    b.cursor = (c) => { q.cursor = c; return b; };
    b.call = async () => ({ records: h.page(kind, q.cursor) });
    return b;
  };
  const P = StellarSdk.Horizon.Server.prototype;
  const real = { effects: P.effects, operations: P.operations, transactions: P.transactions, loadAccount: P.loadAccount };
  P.effects = () => builder("effects");
  P.operations = () => builder("operations");
  P.transactions = () => builder("transactions");
  P.loadAccount = async () => acct();
  try {
    const { app } = require("../server.js");
    const res = await request(app, "GET", `/api/v1/account/${ME}/balances-at?at=2026-01-01T00:02:30Z`);
    assert.equal(res.status, 200);
    assert.equal(res.headers["cache-control"], "no-store");
    assert.equal(res.body.address, ME);
    assert.equal(res.body.at, "2026-01-01T00:02:30.000Z");
    assert.deepEqual([res.body.exact, res.body.existed], [true, true]);
    assert.deepEqual(byAsset(res.body), { XLM: ["100.0000000", "94.9999800"], USDC: ["250.0000000", "200.0000000"] });

    assert.equal((await request(app, "GET", `/api/v1/account/${ME}/balances-at?at=yesterday-ish`)).status, 400);
    assert.equal((await request(app, "GET", `/api/v1/account/${ME}/balances-at`)).status, 400);
    assert.equal((await request(app, "GET", `/api/v1/account/${ME}/balances-at?at=2999-01-01T00:00:00Z`)).status, 400, "not in the future");
    assert.equal((await request(app, "GET", "/api/v1/account/GBAD/balances-at?at=2026-01-01T00:02:30Z")).status, 400);
    const foreign = await request(app, "GET", `/api/v1/account/${ME}/balances-at?at=2026-01-01T00:02:30Z`, { headers: { "Sec-Fetch-Site": "cross-site", Origin: "https://evil.example" } });
    assert.equal(foreign.status, 403, "only from the site's own pages");
  } finally {
    Object.assign(P, real);
  }
});

// ── The Tokens tab ──────────────────────────────────────────────────────────

const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
function lift(name) {
  const at = html.indexOf(`function ${name}(`);
  assert.ok(at > 0, `the page has ${name}`);
  const start = html.lastIndexOf("\n", at) + 1;
  const src = html.slice(start);
  return src.slice(0, src.indexOf("\n    }\n") + 6);
}
const escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** The page's "Balances at" functions, with a fake fetch and a date input. */
function tab({ answer, input = "2026-11-30T18:00", balances = [] } = {}) {
  const fns = ["balancesAtHtml", "balancesAtResultHtml", "showBalancesAt", "utcOffsetLabel", "localInputValue", "fmtWhen", "stroopsOf", "fmt", "shortenAddr", "loadJson", "loadFailedHtml"];
  const env = { calls: [], renders: 0 };
  const p = new Function("env", `
    const { API_BASE, currentData, escapeHtml, document } = env;
    let balancesAt = null;
    const currentTab = "tokens";
    const fetch = async (url) => { env.calls.push(url); const [status, body] = env.answer(); return { ok: status < 300, status, json: async () => body }; };
    const renderTabContent = () => { env.renders++; };
    ${fns.map(lift).join("\n")}
    return { balancesAtHtml, showBalancesAt, stroopsOf, utcOffsetLabel, state: () => balancesAt };
  `)(Object.assign(env, {
    API_BASE: "", escapeHtml, answer,
    currentData: { address: ME, balances },
    document: { getElementById: () => ({ value: input }) },
  }));
  return { ...p, env };
}
const ok = (body) => () => [200, body];

test("Tokens tab: the picked moment is sent as UTC, and each asset shows then, now and the change", async () => {
  const t = tab({
    answer: ok({ address: ME, at: new Date(2026, 10, 30, 18).toISOString(), exact: true, existed: true, moved: 1, balances: [
      { asset: "USDC", asset_id: USDC_ISSUER, then: "250.0000000", now: "200.0000000" },
      { asset: "XLM", asset_id: "native", then: "100.0000000", now: "100.0000000" },
      { asset: "pool shares", asset_id: "a468d41d8e9b8f3c7209651608b74b7db7ac9952dcae0cdf24871d1d9c7b0088", then: "0.0000000", now: "0.5000000" },
      { asset: "<b>X</b>", asset_id: EURC_ISSUER, then: "", now: "3.0000000" },
      { asset: "EURC", asset_id: EURC_ISSUER, then: "1000000000.0000000", now: "1000000000.0000001" },
    ] }),
    balances: [{ type: "soroban_token", asset: { code: "BLND" } }, { type: "native", asset: { code: "XLM" } }],
  });
  await t.showBalancesAt();
  assert.deepEqual(t.env.calls, [`/api/v1/account/${ME}/balances-at?at=${encodeURIComponent(new Date("2026-11-30T18:00").toISOString())}`]);
  assert.equal(t.env.renders, 2, "once while reading, once with the answer");
  const out = t.balancesAtHtml();
  const rows = out.split('<div class="bat-row">').slice(1);
  assert.equal(rows.length, 5);
  assert.match(rows[0], /XLM.*Native.*100\.00.*100\.00.*—/s, "XLM first; no change: a dash");
  const usdc = rows.find((r) => r.includes(">USDC<"));
  assert.match(usdc, /data-label="Then">250\.00<\/div>\s*<div class="bat-num" data-label="Now">200\.00<\/div>\s*<div class="bat-num negative" data-label="Change">−50\.00<\/div>/);
  const pool = rows.find((r) => r.includes("Pool shares"));
  assert.match(pool, /data-label="Then">0<\/div>\s*<div class="bat-num" data-label="Now">0\.5000000<\/div>\s*<div class="bat-num positive" data-label="Change">\+0\.5000000<\/div>/, "zero as 0");
  const eurc = rows.find((r) => r.includes(">EURC<"));
  assert.match(eurc, /data-label="Then">1,000,000,000\.0000000<\/div>\s*<div class="bat-num" data-label="Now">1,000,000,000\.0000001<\/div>\s*<div class="bat-num positive" data-label="Change">\+0\.0000001<\/div>/, "a change too small for two decimals: all seven, exact");
  const x = rows.find((r) => r.includes("&lt;b&gt;X&lt;/b&gt;"));
  assert.ok(x && !out.includes("<b>X</b>"), "asset codes escaped");
  assert.match(x, />unknown<\/span><\/div>\s*<div class="bat-num" data-label="Now">3\.00<\/div>\s*<div class="bat-num " data-label="Change"><\/div>/, "moved while read: unknown, no change");
  assert.match(out, /Soroban-only tokens and DeFi positions aren't included: Horizon doesn't record their transfers \(this wallet holds BLND now\)/);
  assert.match(out, /value="2026-11-30T18:00"/, "the picked moment stays in the box");
  assert.match(out, /data-action="clear-balances-at"/);
});

test("Tokens tab: not yet created, can't tell, a failed read, and a missing or future moment", async () => {
  const at = new Date(2026, 10, 30, 18).toISOString();
  const say = async (answer, input) => { const t = tab({ answer, input }); await t.showBalancesAt(); return { out: t.balancesAtHtml(), calls: t.env.calls }; };
  assert.match((await say(ok({ at, exact: true, existed: false, from: "2026-12-01T00:00:00Z" }))).out, /This wallet didn't exist yet on .*: it was created on /);
  assert.match((await say(ok({ at, exact: false, reason: "history", oldest: "2025-11-07T07:43:39Z" }))).out, /Can't tell the balances on .*: Horizon's history of this wallet starts later \(.*\)\. Pick a later moment\./);
  assert.match((await say(ok({ at, exact: false, reason: "limit", limit: "time limit", oldest: "2026-12-12T00:00:00Z" }))).out, /too long to read back that far at once \(it got back to .*\)\. Pick a later moment, or download the full history \(CSV\)/);
  assert.match((await say(() => [429, { error: "Other history reads are running. Try again in a minute." }])).out, /Couldn't load the balances: Other history reads are running/);
  const none = await say(ok({}), "");
  assert.match(none.out, /Pick a date and time first\./);
  assert.deepEqual(none.calls, [], "nothing asked");
  const future = await say(ok({}), "2999-01-01T00:00");
  assert.match(future.out, /Pick a moment in the past\./);
  assert.deepEqual(future.calls, []);
});

test("Tokens tab: exact amounts, and the viewer's time zone named", () => {
  const t = tab();
  assert.equal(t.stroopsOf("123.4567890"), 1234567890n);
  assert.equal(t.stroopsOf("-0.0000001"), -1n);
  assert.equal(t.stroopsOf("5"), 50000000n);
  assert.match(t.utcOffsetLabel(new Date()), /^UTC[+-]\d{1,2}(:\d{2})?$/);
  assert.match(t.balancesAtHtml(), /<input type="datetime-local" id="balancesAtInput" max="\d{4}-\d\d-\d\dT\d\d:\d\d" value="">/);
  assert.ok(html.includes("let html = balancesAtHtml() + `"), "the bar leads the Tokens tab");
  // On phones each amount is a labelled line; an empty change isn't shown.
  assert.match(html, /\.bat-num::before \{ content: attr\(data-label\);/);
  assert.match(html, /\.bat-num:empty \{ display: none; \}/);
});
