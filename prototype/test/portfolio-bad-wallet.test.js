// One wrong saved wallet used to break My Portfolio for good.
//
// The page saved any 56-character text starting with G, and had no limit on
// how many. POST /api/v1/portfolio refused the WHOLE list (400) for one
// address outside /^G[A-Z2-7]{55}$/ (an O typed as 0, say) or for a 26th
// wallet, and the page then showed only "Failed to load portfolio" and "Try
// again": no wallet list, no remove button, the same after a reload. Only
// clearing the site's data got it back.
//
// Now: the page checks an address as the server does (checksum included) and
// keeps to 25 wallets; the server answers each bad or extra wallet with an
// error and loads the rest; and if My Portfolio still can't load, the page
// lists the saved wallets with their remove buttons.

const { request } = require("./helpers");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { Keypair, StrKey } = require("@stellar/stellar-sdk");

const { app, __setTestDeps } = require("../server.js");

// No Horizon, no CoinGecko, no adapters; loadAccount counts its calls.
const loaded = [];
__setTestDeps({
  getHorizon: () => ({
    loadAccount: async (address) => {
      loaded.push(address);
      return { balances: [{ asset_type: "native", balance: "100.0000000" }], accountId: () => address };
    },
  }),
  getXLMPrice: async () => ({ usd: 0.1, change24h: 0, source: "test", confidence: "high" }),
  collectDefiPositions: async () => ({ defiPositions: [], defiByPool: [], totalUSD: 0, degraded: [] }),
  resolveSorobanTokens: async () => [],
  discoverSorobanTokens: async () => [],
  primeKnownPrices: async () => {},
});

const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
function lift(name) {
  const at = html.indexOf(`function ${name}(`);
  assert.ok(at > 0, `the page has ${name}`);
  const start = html.lastIndexOf("\n", at) + 1; // keep "async"
  const src = html.slice(start);
  return src.slice(0, src.indexOf("\n    }\n") + 6);
}
const escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const isAccountAddress = new Function(`${lift("isAccountAddress")}\nreturn isAccountAddress;`)();

const GOOD = "GDPUH5XLZPJBWXSWWY4SQDXHBUUJG2BG3OY3EZ273RFVSRVZZLBV2UUF";
const TYPO = "GDPUH5XLZPJBWXSWWY4SQDXHBUUJG2BG30Y3EZ273RFVSRVZZLBV2UUF"; // O typed as 0
const post = (addresses) => request(app, "POST", "/api/v1/portfolio", { body: { addresses } });

test("the page checks an address as the server's StrKey does, checksum included", () => {
  assert.equal(isAccountAddress(GOOD), true);
  assert.equal(isAccountAddress(TYPO), false, "O typed as 0");
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  for (let i = 0; i < 300; i++) {
    const a = Keypair.random().publicKey();
    assert.equal(isAccountAddress(a), true, a);
    // Any one character changed (keeping the shape) fails the checksum, as StrKey says.
    const at = 1 + (i % 55);
    const ch = A[(A.indexOf(a[at]) + 1 + (i % 31)) % 32];
    const typo = a.slice(0, at) + ch + a.slice(at + 1);
    assert.equal(isAccountAddress(typo), StrKey.isValidEd25519PublicKey(typo), typo);
    assert.equal(isAccountAddress(typo), false, typo);
  }
  for (const bad of ["", null, undefined, 42, GOOD.toLowerCase(), GOOD.slice(0, 55), GOOD + "A", "S" + GOOD.slice(1),
    StrKey.encodeContract(Buffer.alloc(32, 7)), StrKey.encodeEd25519SecretSeed(Buffer.alloc(32, 7)),
    "G" + StrKey.encodeContract(Buffer.alloc(32, 7)).slice(1)]) {
    assert.equal(isAccountAddress(bad), false, String(bad));
  }
  // A key with a good checksum but another version byte (49: also starts
  // with G) is not an account address.
  const crc16 = (buf) => { let c = 0; for (const b of buf) { c ^= b << 8; for (let k = 0; k < 8; k++) c = c & 0x8000 ? ((c << 1) ^ 0x1021) & 0xffff : (c << 1) & 0xffff; } return c; };
  const body = Buffer.concat([Buffer.from([49]), Buffer.alloc(32, 9)]);
  const c = crc16(body);
  const raw = Buffer.concat([body, Buffer.from([c & 0xff, c >> 8])]);
  let bits = "";
  for (const b of raw) bits += b.toString(2).padStart(8, "0");
  const other = bits.match(/.{5}/g).map((g) => A[parseInt(g, 2)]).join("");
  assert.equal(other[0], "G");
  assert.equal(other.length, 56);
  assert.equal(StrKey.isValidEd25519PublicKey(other), false);
  assert.equal(isAccountAddress(other), false, "version 49");
});

test("the server loads the good wallets and answers a bad one with its error", async () => {
  loaded.length = 0;
  const res = await post([GOOD, TYPO, "gABC", 42, "x".repeat(500)]);
  assert.equal(res.status, 200, res.raw);
  assert.deepEqual(loaded, [GOOD], "Horizon is asked only for the good address");
  const byAddress = new Map(res.body.wallets.map((w) => [w.address, w]));
  assert.equal(byAddress.get(GOOD).error, undefined);
  assert.equal(byAddress.get(GOOD).totalValueUSD, 10);
  for (const a of [TYPO, "gABC", "42", "x".repeat(100)]) {
    const w = byAddress.get(a);
    assert.ok(w, `an entry for ${a.slice(0, 10)}`);
    assert.deepEqual(w, { address: a, error: "Not a valid Stellar address", totalValueUSD: 0, balanceCount: 0, balances: [], defiPositions: [], defiByPool: [] });
  }
  assert.equal(res.body.walletCount, 5);
  assert.equal(res.body.totalValueUSD, 10, "the bad ones add nothing");
  assert.deepEqual(res.body.aggregatedBalances.map((b) => b.code), ["XLM"]);
});

test("over 25: the first 25 load, the rest say why; an address listed twice counts once", async () => {
  loaded.length = 0;
  const list = Array.from({ length: 27 }, () => Keypair.random().publicKey());
  const res = await post([list[0], ...list]);
  assert.equal(res.status, 200, res.raw);
  assert.deepEqual(loaded.sort(), list.slice(0, 25).sort(), "25 loaded, the duplicate once");
  const refused = res.body.wallets.filter((w) => w.error);
  assert.deepEqual(refused.map((w) => w.address).sort(), list.slice(25).sort());
  for (const w of refused) assert.equal(w.error, "Not loaded: My Portfolio loads 25 wallets at most");
  assert.equal(res.body.walletCount, 27);
  assert.equal(res.body.totalValueUSD, 250);
});

test("an empty list is unchanged, and a list of only bad addresses still answers", async () => {
  const empty = await post([]);
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body, { network: "mainnet", walletCount: 0, totalValueUSD: 0, wallets: [], aggregatedBalances: [] });
  loaded.length = 0;
  const bad = await post([TYPO]);
  assert.equal(bad.status, 200);
  assert.equal(loaded.length, 0);
  assert.deepEqual(bad.body.wallets.map((w) => w.error), ["Not a valid Stellar address"]);
  assert.equal(bad.body.totalValueUSD, 0);
});

/** addWalletToPortfolio with a fake list, alert and fetch. */
function adder(list) {
  const env = { alerts: [], posts: [], saved: null };
  const p = new Function("env", `
    let walletList = env.list;
    const currentNetwork = "mainnet", API_BASE = "";
    const alert = (m) => env.alerts.push(m);
    const fetch = (url, opts) => { env.posts.push(url); return Promise.resolve({}); };
    const saveWalletListLocal = (l) => { env.saved = l; };
    const saverId = () => "0".repeat(32);
    ${lift("isAccountAddress")}
    const MAX_PORTFOLIO_WALLETS = 25;
    ${lift("addWalletToPortfolio")}
    return { addWalletToPortfolio, list: () => walletList };
  `)(Object.assign(env, { list }));
  return { ...p, env };
}

test("the page won't save a mistyped address or a 26th wallet, and says why", async () => {
  const a = adder([{ address: GOOD, label: "Main" }]);
  assert.equal(await a.addWalletToPortfolio(TYPO, "typo"), false);
  assert.match(a.env.alerts[0], /isn't a valid Stellar address\. Check it for typos: O and 0/);
  assert.equal(a.list().length, 1, "not saved");
  assert.deepEqual(a.env.posts, [], "the server isn't told");

  const full = adder(Array.from({ length: 24 }, () => ({ address: Keypair.random().publicKey() })));
  assert.equal(await full.addWalletToPortfolio(GOOD, null), true, "the 25th is saved");
  assert.equal(full.list().length, 25);
  assert.equal(await full.addWalletToPortfolio(GOOD, null), true, "one already saved is fine");
  assert.equal(full.env.alerts.length, 0);
  assert.equal(await full.addWalletToPortfolio(Keypair.random().publicKey(), null), false, "the 26th isn't");
  assert.match(full.env.alerts[0], /holds up to 25 wallets\. Remove one to add another\./);
  assert.equal(full.list().length, 25);
  assert.deepEqual(full.env.posts, ["/api/v1/wallets"], "only the saved one went to the server");

  const quiet = adder(Array.from({ length: 25 }, () => ({ address: Keypair.random().publicKey() })));
  assert.equal(await quiet.addWalletToPortfolio(TYPO, null, { quiet: true }), false);
  assert.equal(await quiet.addWalletToPortfolio(GOOD, null, { quiet: true }), false);
  assert.deepEqual(quiet.env.alerts, [], "quiet: the shared-list save counts them instead");
  assert.match(html, /const ok = await addWalletToPortfolio\(w\.address, w\.label, \{ quiet: true \}\);/);
  assert.match(html, /skipped: not a valid address, or over the \$\{MAX_PORTFOLIO_WALLETS\}-wallet limit/);
});

/** loadMultiWalletPortfolio with a fake fetch answering `answer`. */
function portfolioPage(list, answer) {
  const app = { innerHTML: "" };
  const p = new Function("env", `
    let walletList = env.list, multiWalletMode = false, portfolioData = null, portfolioFetchedAt = 0;
    const sharedView = { active: false };
    const API_BASE = "";
    const escapeHtml = env.escapeHtml;
    const document = { getElementById: () => env.app };
    const location = { hash: "", pathname: "/", search: "" };
    const history = { pushState() {} };
    const WalletUrl = { accountFromHash: () => null };
    let epoch = 0;
    const claimRender = () => ++epoch;
    const renderSuperseded = (t) => t !== epoch;
    const fetch = async () => env.answer();
    const applyLocalWalletLabels = () => {};
    const renderMultiWalletView = () => { env.app.innerHTML = "RENDERED"; };
    const shortenAddr = (a) => a ? a.slice(0, 6) + "..." + a.slice(-4) : "";
    ${lift("isAccountAddress")}
    ${lift("savedWalletsHtml")}
    ${lift("loadMultiWalletPortfolio")}
    return { loadMultiWalletPortfolio };
  `)({ list, answer, app, escapeHtml });
  return { ...p, app };
}

test("if My Portfolio can't load, the saved wallets are listed with their remove buttons", async () => {
  const list = [{ address: GOOD, label: "Main <b>" }, { address: TYPO, label: null }];
  const page = portfolioPage(list, () => ({ ok: false, status: 429, json: async () => ({ error: "Rate limit exceeded — 60 requests per minute" }) }));
  await page.loadMultiWalletPortfolio();
  const out = page.app.innerHTML;
  assert.match(out, /<div class="error-banner">Couldn&#39;t load your portfolio: Rate limit exceeded — 60 requests per minute<\/div>/);
  assert.match(out, /<div class="wallet-panel saved-wallets">[\s\S]*Your saved wallets \(2\)/, "its remove buttons always shown (CSS below)");
  const rows = out.split(/<div class="wallet-item(?=[" ])/).slice(1);
  assert.equal(rows.length, 2);
  assert.match(rows[0], /^">[\s\S]*Main &lt;b&gt;[\s\S]*data-action="remove-wallet" data-address="GDPUH5XLZPJBWXSWWY4SQDXHBUUJG2BG3OY3EZ273RFVSRVZZLBV2UUF"/);
  assert.match(rows[1], /^ has-error">[\s\S]*<div class="wallet-item-address full">GDPUH5XLZPJBWXSWWY4SQDXHBUUJG2BG30Y3EZ273RFVSRVZZLBV2UUF<\/div>[\s\S]*Not a valid Stellar address[\s\S]*data-action="remove-wallet" data-address="GDPUH5XLZPJBWXSWWY4SQDXHBUUJG2BG30Y3EZ273RFVSRVZZLBV2UUF"/);
  assert.match(out, /data-action="enter-portfolio-mode">Try again/);

  // No reason in the answer (not JSON): the old words.
  const other = portfolioPage(list, () => ({ ok: false, status: 502, json: async () => { throw new Error("not json"); } }));
  await other.loadMultiWalletPortfolio();
  assert.match(other.app.innerHTML, /<div class="error-banner">Failed to load portfolio<\/div>/);
  assert.match(other.app.innerHTML, /Your saved wallets \(2\)/);

  // Loaded: the normal view.
  const ok = portfolioPage(list, () => ({ ok: true, json: async () => ({ wallets: [] }) }));
  await ok.loadMultiWalletPortfolio();
  assert.equal(ok.app.innerHTML, "RENDERED");
});

test("in the wallet list, a wallet that couldn't load says why and can be removed on a phone", () => {
  const src = lift("renderMultiWalletView");
  assert.match(src, /\$\{w\.error \? " has-error" : ""\}" data-action="switch-wallet-view"/);
  assert.match(src, /\$\{w\.error \? `<div class="wallet-item-assets wallet-item-error">\$\{escapeHtml\(w\.error\)\}<\/div>` : `<div class="wallet-item-assets">\$\{pct\}% · \$\{w\.balanceCount\} assets<\/div>`\}/);
  // Its whole address (the short form can look just like a good one's), escaped:
  // the server now echoes what it was sent.
  assert.match(src, /<div class="wallet-item-address\$\{w\.error \? " full" : ""\}">\$\{escapeHtml\(w\.error \? w\.address : shortenAddr\(w\.address\)\)\}<\/div>/);
  assert.match(html, /\.wallet-item\.has-error \.wallet-item-remove, \.saved-wallets \.wallet-item-remove \{ opacity: 1; \}/);
  assert.match(html, /\.wallet-item-address\.full \{ overflow-wrap: anywhere; \}/);
});
