// The Claimable tab: when this wallet can claim each balance, and all of them.
//
// The tab listed every claimable balance alike, "1 claimant" and an amount.
// AQUA locked for ICE is a claimable balance its owner can claim only "not
// before" a date years ahead: on mainnet, one wallet's 69 balances were 34
// such locks (2029 to 2031) and 35 claimable now, all shown the same way and
// cut at 50 without a word. A failed load read "No claimable balances".

const { request } = require("./helpers");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { Keypair } = require("@stellar/stellar-sdk");

const { claimWindow } = require("../lib/claim-window");
const { app, __setTestDeps } = require("../server.js");

const NOW = Date.parse("2026-12-02T12:00:00Z") / 1000;
const DAY = 86400;
const at = (t) => new Date(t * 1000).toISOString();
const before = (t) => ({ abs_before: at(t), abs_before_epoch: String(t) });

test("claimWindow: the simple conditions", () => {
  assert.deepEqual(claimWindow({ unconditional: true }, NOW), { status: "now", from: null, until: null });
  assert.deepEqual(claimWindow(before(NOW + DAY), NOW), { status: "now", from: null, until: at(NOW + DAY) });
  assert.deepEqual(claimWindow(before(NOW - DAY), NOW), { status: "expired", from: null, until: at(NOW - DAY) });
  // An ICE lock as Horizon serves it (mainnet, 2026-12-02).
  const lock = { not: { abs_before: "2029-12-03T10:03:46Z", abs_before_epoch: "1890986626" } };
  assert.deepEqual(claimWindow(lock, NOW), { status: "later", from: "2029-12-03T10:03:46.000Z", until: null });
  assert.deepEqual(claimWindow({ not: before(NOW - DAY) }, NOW), { status: "now", from: null, until: null });
  assert.deepEqual(claimWindow({ not: { unconditional: true } }, NOW), { status: "never", from: null, until: null });
  assert.equal(claimWindow({ not: { not: before(NOW + DAY) } }, NOW).status, "now");
});

test("claimWindow: 'before' is strictly before, and the time given wins over its text", () => {
  assert.equal(claimWindow(before(NOW), NOW).status, "expired");
  assert.equal(claimWindow({ not: before(NOW) }, NOW).status, "now");
  assert.equal(claimWindow({ abs_before: at(NOW + DAY) }, NOW).until, at(NOW + DAY));
  assert.equal(claimWindow({ abs_before: at(NOW - DAY), abs_before_epoch: String(NOW + DAY) }, NOW).status, "now");
});

test("claimWindow: and, or", () => {
  const between = (a, b) => ({ and: [{ not: before(a) }, before(b)] });
  assert.deepEqual(claimWindow(between(NOW - DAY, NOW + DAY), NOW), { status: "now", from: null, until: at(NOW + DAY) });
  assert.deepEqual(claimWindow(between(NOW + DAY, NOW + 2 * DAY), NOW), { status: "later", from: at(NOW + DAY), until: at(NOW + 2 * DAY) });
  assert.deepEqual(claimWindow(between(NOW - 2 * DAY, NOW - DAY), NOW), { status: "expired", from: null, until: at(NOW - DAY) });
  assert.equal(claimWindow(between(NOW + DAY, NOW - DAY), NOW).status, "never");
  // Before yesterday, or from tomorrow: now is in the gap.
  const gap = { or: [before(NOW - DAY), { not: before(NOW + DAY) }] };
  assert.deepEqual(claimWindow(gap, NOW), { status: "later", from: at(NOW + DAY), until: null });
  // Overlapping windows merge; the later of two pending ones isn't the next.
  const twoWindows = { or: [between(NOW + 3 * DAY, NOW + 5 * DAY), between(NOW + DAY, NOW + 4 * DAY)] };
  assert.deepEqual(claimWindow(twoWindows, NOW), { status: "later", from: at(NOW + DAY), until: at(NOW + 5 * DAY) });
  const apart = { or: [between(NOW + 3 * DAY, NOW + 5 * DAY), between(NOW + DAY, NOW + 2 * DAY)] };
  assert.deepEqual(claimWindow(apart, NOW), { status: "later", from: at(NOW + DAY), until: at(NOW + 2 * DAY) });
  assert.deepEqual(claimWindow({ or: [before(NOW - 2 * DAY), between(NOW - DAY, NOW + DAY)] }, NOW), { status: "now", from: null, until: at(NOW + DAY) });
  // A window inside another doesn't cut it short.
  assert.deepEqual(claimWindow({ or: [before(NOW + 5 * DAY), between(NOW + DAY, NOW + 2 * DAY)] }, NOW), { status: "now", from: null, until: at(NOW + 5 * DAY) });
  assert.deepEqual(claimWindow({ and: [{ unconditional: true }, { not: before(NOW + DAY) }] }, NOW), { status: "later", from: at(NOW + DAY), until: null });
});

test("claimWindow: conditions it can't read", () => {
  for (const p of [undefined, null, {}, { rel_before: "3600" }, { and: [before(NOW)] }, { or: [] }, { and: [{ unconditional: true }, { unconditional: true }, { not: { unconditional: true } }] }, { or: [{ not: { unconditional: true } }, { not: { unconditional: true } }, { unconditional: true }] }, { not: {} }, { abs_before: "soon" }, { and: [{ unconditional: true }, { rel_before: "1" }] }]) {
    assert.deepEqual(claimWindow(p, NOW), { status: "unknown", from: null, until: null }, JSON.stringify(p));
  }
});

// ── The route ───────────────────────────────────────────────────────────────

let pages;
const asked = [];
__setTestDeps({
  getHorizon: () => ({
    claimableBalances: () => ({
      claimant: (who) => {
        const q = { who, limit: null, cursor: null };
        const b = {
          limit: (n) => { q.limit = n; return b; },
          cursor: (c) => { q.cursor = c; return b; },
          call: async () => { asked.push({ ...q }); return { records: pages.shift() || [] }; },
        };
        return b;
      },
    }),
  }),
});

function balance(i, claimants) {
  return { id: `cb${i}`, paging_token: `pt${i}`, amount: "1.0000000", asset: `AQUA:${ISSUER}`, sponsor: ME, claimants, last_modified_ledger: 1 };
}
const ME = Keypair.random().publicKey();
const OTHER = Keypair.random().publicKey();
const ISSUER = Keypair.random().publicKey();
const page = (from, n, claimants) => Array.from({ length: n }, (_, k) => balance(from + k, claimants));

test("the route reads every page, up to 1,000, and says when there are more", async () => {
  pages = [page(0, 200, [{ destination: ME, predicate: { unconditional: true } }]), page(200, 200, []), page(400, 3, [])];
  asked.length = 0;
  let res = await request(app, "GET", `/api/v1/account/${ME}/claimable`);
  assert.equal(res.status, 200, res.raw);
  assert.equal(res.body.count, 403);
  assert.equal(res.body.more, false);
  assert.deepEqual(asked.map((q) => [q.who, q.limit, q.cursor]), [[ME, 200, null], [ME, 200, "pt199"], [ME, 200, "pt399"]]);

  pages = [0, 1, 2, 3, 4, 5].map((k) => page(k * 200, 200, []));
  asked.length = 0;
  res = await request(app, "GET", `/api/v1/account/${ME}/claimable`);
  assert.equal(res.body.count, 1000);
  assert.equal(res.body.more, true);
  assert.equal(asked.length, 5);
});

test("each balance says when this wallet, not another claimant, can claim it", async () => {
  const soon = Math.floor(Date.now() / 1000) + 365 * DAY;
  pages = [[
    balance(1, [{ destination: OTHER, predicate: { unconditional: true } }, { destination: ME, predicate: { not: before(soon) } }]),
    balance(2, [{ destination: ME, predicate: { unconditional: true } }]),
    balance(3, [{ destination: ME, predicate: { not: { unconditional: true } } }]),
    balance(4, [{ destination: OTHER, predicate: { unconditional: true } }]),
  ]];
  const res = await request(app, "GET", `/api/v1/account/${ME}/claimable`);
  assert.equal(res.status, 200, res.raw);
  assert.deepEqual(res.body.claimableBalances.map((b) => b.claim), [
    { status: "later", from: at(soon), until: null },
    { status: "now", from: null, until: null },
    { status: "never", from: null, until: null },
    { status: "unknown", from: null, until: null },
  ]);
  // The rest as before.
  assert.deepEqual(res.body.claimableBalances[1].asset, { code: "AQUA", issuer: ISSUER });
  assert.equal(res.body.claimableBalances[0].claimants.length, 2);
});

// ── The page ────────────────────────────────────────────────────────────────

const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
const escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const PlainWords = require("../public/plain-words");

function lift(name) {
  const start = html.indexOf(`function ${name}(`);
  assert.ok(start > 0, `the page has ${name}`);
  const src = html.slice(start);
  return new Function("escapeHtml", "PlainWords", `${src.slice(0, src.indexOf("\n    }\n") + 6)}\nreturn ${name};`)(escapeHtml, PlainWords);
}

test("a row says when the wallet can claim it", () => {
  const claimText = lift("claimText");
  assert.equal(claimText({ status: "now", until: null }), "Claimable now");
  assert.equal(claimText({ status: "now", until: "2027-01-05T00:00:00.000Z" }), "Claimable until 2027-01-05");
  assert.equal(claimText({ status: "later", from: "2029-12-03T10:03:46.000Z", until: null }), "Locked until 2029-12-03");
  assert.equal(claimText({ status: "later", from: "2027-01-01T00:00:00.000Z", until: "2027-02-01T00:00:00.000Z" }), "Claimable 2027-01-01 to 2027-02-01");
  assert.equal(claimText({ status: "expired", until: "2026-11-01T00:00:00.000Z" }), "Expired 2026-11-01");
  assert.equal(claimText({ status: "never" }), "Not claimable by this wallet");
  assert.equal(claimText({ status: "unknown" }), "Conditions apply");
  assert.equal(claimText(undefined), "Conditions apply");
  assert.equal(claimText({ status: "later", from: "<b>2029-12-03</b>" }), "Locked until &lt;b&gt;2029-12");
});

test("the line above the list: how many can be claimed now, and if it stops short", () => {
  const claimableSummary = lift("claimableSummary");
  const list = [{ claim: { status: "now" } }, { claim: { status: "later" } }, { claim: { status: "now" } }, {}];
  // With a (?) that says what a claimable payment is.
  const tip = PlainWords.tipHtml("claimable");
  assert.match(tip, /has to accept before they arrive/);
  assert.equal(claimableSummary({ claimableBalances: list, more: false }), `<div class="history-dust">2 of 4 can be claimed now.${tip}</div>`);
  assert.equal(claimableSummary({ claimableBalances: list, more: true }), `<div class="history-dust">2 of 4 can be claimed now.${tip} Showing the first 4; this wallet has more.</div>`);
});

test("the rows use them, and a failed load isn't taken for an empty list", () => {
  assert.match(html, /\$\{claimText\(cb\.claim\)\}\$\{others\}/);
  assert.match(html, /'<div class="tx-list">' \+ claimableSummary\(claimableData\)/);
  assert.match(html, /if \(!res\.ok \|\| !Array\.isArray\(data\.claimableBalances\)\) throw new Error\(data\.error\);\n\s+claimableData = data;/);
});
