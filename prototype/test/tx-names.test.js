// Names and flags from Stellar Expert's public directory (lib/directory.js)
// on a transaction's page. fixtures/tx-names.json holds two real mainnet
// transactions and the directory's real answers for their wallets: 1,300 XLM
// sent with no memo to Kraken's deposit account (memo-required), and the
// first 3 of a 98-payment spray by a wallet the directory marks malicious.

const { request } = require("./helpers");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const directory = require("../lib/directory");
const { txWarnings } = require("../lib/tx-warnings");
const { app, __setTestDeps } = require("../server.js");

const F = require("./fixtures/tx-names.json");
const KRAKEN = F.nomemo.directory[0].address;
const SPAMMER = F.flagged.tx.source_account;
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const A = (n) => `G${B32[Math.floor(n / 32) % 32]}${B32[n % 32]}${"Q".repeat(53)}`; // made-up, well-formed

/** A fake directory API: answers from `records`, counts and keeps the URLs asked. */
function fakeApi(records, { status = 200 } = {}) {
  const urls = [];
  const fetch = async (url, opts) => {
    urls.push({ url, opts });
    if (status !== 200) return { ok: false, status, json: async () => ({}) };
    const asked = [...new URL(url).searchParams.getAll("address[]")];
    return { ok: true, status: 200, json: async () => ({ _embedded: { records: records.filter((r) => asked.includes(r.address)) } }) };
  };
  return { fetch, urls };
}

test("the directory: 40 addresses a request, each answer kept a day (a miss too), a failure asked again", async () => {
  const records = [{ address: A(1), name: "One", tags: ["exchange"] }, { address: A(70), name: "Seventy", domain: "seventy.io", tags: ["malicious", "unsafe"] }];
  const api = fakeApi(records);
  directory._setFetch(api.fetch);
  let clock = 1_000_000;
  const now = () => clock;
  const all = Array.from({ length: 85 }, (_, i) => A(i));
  const r = await directory.directoryEntries([...all, A(1), "nope", "", null, "GSHORT"], { now });
  assert.equal(api.urls.length, 3, "85 addresses: 3 requests");
  const asked = api.urls.flatMap(({ url }) => new URL(url).searchParams.getAll("address[]"));
  assert.equal(asked.length, 85, "each well-formed address once; nothing else");
  assert.ok(asked.every((a) => /^[GC][A-Z2-7]{55}$/.test(a)));
  for (const { url, opts } of api.urls) {
    assert.ok(url.startsWith("https://api.stellar.expert/explorer/directory?limit=200&address[]="));
    assert.ok(new URL(url).searchParams.getAll("address[]").length <= directory.BATCH);
    assert.equal(opts.headers["User-Agent"], "StellarScope/1.0");
    assert.ok(opts.signal, "with a time limit");
  }
  assert.equal(r.failed, false);
  assert.deepEqual([...r.entries.keys()].sort(), [A(1), A(70)]);
  assert.deepEqual(r.entries.get(A(70)), { name: "Seventy", domain: "seventy.io", tags: ["malicious", "unsafe"] });
  assert.equal(directory.isFlagged(r.entries.get(A(70))), true);
  assert.equal(directory.isFlagged(r.entries.get(A(1))), false);
  assert.equal(directory.isFlagged({ name: null, domain: null, tags: ["unsafe"] }), true, "unsafe alone is enough");
  assert.equal(directory.isFlagged(undefined), false);

  // Kept: hits and misses alike, for a day.
  await directory.directoryEntries([A(1), A(2)], { now });
  assert.equal(api.urls.length, 3, "nothing asked again");
  clock += 24 * 60 * 60 * 1000 + 1;
  await directory.directoryEntries([A(1), A(2)], { now });
  assert.equal(api.urls.length, 4, "a day later, asked again");

  // A failed request: said, nothing kept, asked again next time.
  const down = fakeApi(records, { status: 503 });
  directory._setFetch(down.fetch);
  const d1 = await directory.directoryEntries([A(1)], { now });
  assert.deepEqual([d1.failed, d1.entries.size], [true, 0]);
  await directory.directoryEntries([A(1)], { now });
  assert.equal(down.urls.length, 2);
  directory._setFetch(null);
});

test("under the tests, nothing is fetched unless a test gives a fetch", async () => {
  const real = global.fetch;
  global.fetch = () => { throw new Error("no internet in tests"); };
  try {
    directory._setFetch(null);
    assert.deepEqual(await directory.directoryEntries([A(1)]), { entries: new Map(), failed: false });
  } finally {
    global.fetch = real;
  }
});

const dirOf = (k) => new Map(F[k].directory.map((r) => [r.address, { name: r.name, domain: r.domain, tags: r.tags }]));
const warn = (k, extra = {}) => txWarnings({ hash: F[k].tx.hash, memoType: F[k].tx.memo_type, memo: F[k].tx.memo, accounts: [F[k].tx.source_account, ...F[k].ops.map((o) => o.to)], contracts: [], ...extra }, F[k].ops, { directory: dirOf(k) }).warnings;

test("warnings: a flagged wallet or contract; a payment to a memo-required exchange with no memo", () => {
  assert.deepEqual(warn("flagged").filter((w) => w.kind === "flagged"), [{ kind: "flagged", address: SPAMMER, name: "Spam", tags: ["malicious", "unsafe"] }]);
  const [w] = warn("nomemo");
  assert.deepEqual(w, { kind: "memo-missing", from: F.nomemo.ops[0].from, to: KRAKEN, name: "Kraken" });

  // Not with a memo, not for a tiny amount, not from another exchange.
  assert.deepEqual(warn("nomemo", { memoType: "id", memo: "1209231013" }), []);
  const tiny = [{ ...F.nomemo.ops[0], amount: "0.0010000" }];
  assert.deepEqual(txWarnings({ hash: "t", memoType: "none", memo: null, accounts: [], contracts: [] }, tiny, { directory: dirOf("nomemo") }).warnings.filter((x) => x.kind === "memo-missing"), []);
  const fromExchange = new Map([...dirOf("nomemo"), [F.nomemo.ops[0].from, { name: "Some exchange", domain: null, tags: ["exchange"] }]]);
  assert.deepEqual(txWarnings({ hash: "t", memoType: "none", memo: null, accounts: [], contracts: [] }, F.nomemo.ops, { directory: fromExchange }).warnings, []);

  // A contract the directory flags, named once however often it's called.
  const C = `C${"B".repeat(55)}`;
  const flagged = txWarnings({ hash: "t", memoType: "none", accounts: [], contracts: [C, C] }, [], { directory: new Map([[C, { name: "Theft Contract", domain: null, tags: ["malicious"] }]]) }).warnings;
  assert.deepEqual(flagged, [{ kind: "flagged", address: C, name: "Theft Contract", tags: ["malicious"] }]);
  // No directory: none of these.
  assert.deepEqual(txWarnings({ hash: "t", memoType: "none", accounts: [KRAKEN], contracts: [] }, F.nomemo.ops).warnings, []);
});

// ── The route ───────────────────────────────────────────────────────────────

__setTestDeps({
  getHorizon: () => ({
    transactions: () => ({ transaction: () => ({ call: async () => F.nomemo.tx }) }),
    operations: () => ({
      forTransaction: () => ({ limit: () => ({ call: async () => ({ records: F.nomemo.ops }) }) }),
      forAccount: () => ({ order: () => ({ limit: () => ({ call: async () => ({ records: [] }) }) }) }),
    }),
    effects: () => ({ forTransaction: () => ({ limit: () => ({ call: async () => ({ records: [] }) }) }) }),
  }),
});

test("GET /api/v1/tx/:hash gives the wallets' names and the directory's warnings", async () => {
  const api = fakeApi(F.nomemo.directory);
  directory._setFetch(api.fetch);
  const res = await request(app, "GET", `/api/v1/tx/${F.nomemo.tx.hash}`);
  assert.equal(res.status, 200, res.raw);
  assert.equal(api.urls.length, 1);
  assert.deepEqual(new URL(api.urls[0].url).searchParams.getAll("address[]").sort(), [...new Set([F.nomemo.tx.source_account, F.nomemo.tx.fee_account, KRAKEN])].sort(), "every wallet the transaction names, once");
  assert.deepEqual(res.body.names, { [KRAKEN]: { name: "Kraken", tags: ["exchange", "memo-required"] } });
  assert.equal(res.body.directoryCheck, "done");
  assert.deepEqual(res.body.warnings.map((w) => w.kind), ["memo-missing"]);
  assert.equal(res.headers["cache-control"], "public, max-age=3600");

  // The directory down: the page still loads, says so, and is checked again soon.
  directory._setFetch(fakeApi([], { status: 503 }).fetch);
  const down = await request(app, "GET", `/api/v1/tx/${F.nomemo.tx.hash}`);
  assert.equal(down.status, 200);
  assert.deepEqual([down.body.directoryCheck, down.body.names, down.body.warnings], ["failed", {}, []]);
  assert.equal(down.headers["cache-control"], "public, max-age=60");
  directory._setFetch(null);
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

/** A small stand-in for the page's DOM: links to wallets, and what gets put after them. */
function fakeDom(links) {
  const made = [];
  const node = (props) => {
    const n = { ...props, siblings: [], after(el) { n.siblings.push(el); } };
    return n;
  };
  const anchors = links.map(([href, text]) => node({ href, textContent: text, title: "", getAttribute: () => href }));
  const document = { createElement: () => { const el = node({ className: "", textContent: "", title: "" }); made.push(el); return el; } };
  const root = { querySelectorAll: (sel) => { assert.equal(sel, 'a[href^="#/account/"]'); return anchors; } };
  return { anchors, document, root, made };
}
const page = (document) => new Function("escapeHtml", "document", `${["shortenAddr", "txIcon", "walletAvatar", "walletChip", "txWarningsHtml", "nameWalletLinks"].map(lift).join("\n")}\nreturn { txWarningsHtml, nameWalletLinks };`)(escapeHtml, document);

test("names on the page's wallet links: the name for a short link, after a full one, a flag; never by look-alike", () => {
  const LOOK = KRAKEN.slice(0, 5) + "Z".repeat(47) + KRAKEN.slice(-4); // same first 5 and last 4
  const dom = fakeDom([
    [`#/account/${KRAKEN}`, `${KRAKEN.slice(0, 6)}...${KRAKEN.slice(-4)}`],
    [`#/account/${KRAKEN}`, KRAKEN],
    [`#/account/${LOOK}`, `${LOOK.slice(0, 6)}...${LOOK.slice(-4)}`],
    [`#/account/${SPAMMER}`, `${SPAMMER.slice(0, 6)}...${SPAMMER.slice(-4)}`],
    [`#/account/${A(9)}`, "<img src=x>"],
  ]);
  const { nameWalletLinks } = page(dom.document);
  nameWalletLinks(dom.root, {
    [KRAKEN]: { name: "Kraken", tags: ["exchange", "memo-required"] },
    [SPAMMER]: { name: "Spam", tags: ["malicious", "unsafe"] },
    [A(9)]: { name: "<b>bold</b>", tags: [] },
  });
  const [short, full, look, spam, odd] = dom.anchors;
  assert.deepEqual([short.textContent, short.title], ["Kraken", KRAKEN], "short: the name, the full address on hover");
  assert.equal(full.textContent, KRAKEN, "full: kept");
  assert.deepEqual(full.siblings.map((s) => [s.className, s.textContent]), [["tx-page-name", "Kraken"]]);
  assert.equal(look.textContent, `${LOOK.slice(0, 6)}...${LOOK.slice(-4)}`, "a look-alike keeps its own address");
  assert.equal(look.siblings.length, 0);
  assert.equal(spam.textContent, "Spam");
  assert.deepEqual(spam.siblings.map((s) => [s.className, s.textContent, s.title]), [["tx-page-flagged", "flagged", "Marked malicious and unsafe in Stellar Expert's directory"]]);
  assert.equal(odd.textContent, "<b>bold</b>", "names go in as text, never HTML");
  // Nothing to name: nothing touched.
  const quiet = fakeDom([[`#/account/${KRAKEN}`, "x"]]);
  page(quiet.document).nameWalletLinks(quiet.root, undefined);
  assert.equal(quiet.anchors[0].textContent, "x");
});

test("the caution box: flagged wallets and contracts, a missing exchange memo, an unreachable directory", () => {
  const { txWarningsHtml } = page({});
  const items = (out) => (out.match(/<li>.*?<\/li>/gs) || []).map((li) => li.replace(/<[^>]+>/g, ""));
  const short = (a) => `${a.slice(0, 6)}...${a.slice(-4)}`;
  const C = `C${"B".repeat(55)}`;

  const flagged = txWarningsHtml({ warnings: [{ kind: "flagged", address: SPAMMER, name: "Spam", tags: ["malicious", "unsafe"] }, { kind: "flagged", address: C, name: "Theft <Contract>", tags: ["malicious"] }], lookalikeCheck: "none", directoryCheck: "done" });
  assert.match(flagged, /Caution<\/span> This transaction involves a flagged contract/);
  assert.deepEqual(items(flagged), [
    `Flagged wallet. ${short(SPAMMER)} is marked malicious and unsafe in Stellar Expert's directory. Don't send it anything or sign what it asks for.`,
    `Flagged contract. ${short(C)} (Theft &lt;Contract&gt;) is marked malicious in Stellar Expert's directory. Don't send it anything or sign what it asks for.`,
  ]);
  assert.match(flagged, new RegExp(`<a href="#/account/${SPAMMER}"`), "a wallet: a link (named by nameWalletLinks)");
  assert.match(flagged, /What to do:<\/strong> Don't send anything to flagged wallets or contracts and never share a secret key\./);
  assert.match(flagged, /Flags and exchanges come from Stellar Expert's public directory\./);

  const memo = txWarningsHtml({ warnings: [{ kind: "memo-missing", from: F.nomemo.ops[0].from, to: KRAKEN, name: "Kraken" }], lookalikeCheck: "done", directoryCheck: "done" });
  assert.match(memo, /Caution<\/span> Check where this payment went/);
  assert.deepEqual(items(memo), [`No memo for an exchange. ${short(KRAKEN)} is a shared deposit account that needs a memo to tell whose deposit it is, and this payment has none. If it was yours, contact the exchange with this transaction's hash.`]);
  assert.match(memo, /What to do:<\/strong> Always add the memo an exchange gives you and never share a secret key\./);

  assert.match(txWarningsHtml({ warnings: [], lookalikeCheck: "done", directoryCheck: "failed" }), /tx-page-caution quiet.*Couldn't reach Stellar Expert's directory just now, so wallet names and its scam flags are missing\./s);
  assert.equal(txWarningsHtml({ warnings: [], lookalikeCheck: "done", directoryCheck: "done" }), "");
});

test("names are put on after the transaction's page is drawn", () => {
  assert.ok(html.includes("app.innerHTML = transactionPageHtml(data);\n        nameWalletLinks(app, data.names);"));
});
