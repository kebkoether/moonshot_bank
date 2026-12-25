// Stellar's terms in everyday words on the wallet page, and a (?) for the
// few that have to stay.
//
// The History tab named operations the way Horizon does, underscores
// swapped for spaces: "path payment strict send", "invoke host function",
// "change trust". The header said "Subentries", the stats "LP / DeFi" and
// "3 classic LP", a DeFi card "concentrated lp", and an empty tab just "No
// claimable balances". public/plain-words.js holds the words and the tips;
// index.html uses them.

const { request } = require("./helpers");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const W = require("../public/plain-words.js");
const { app } = require("../server.js");

const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
const escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const unescape = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

function lift(name) {
  const at = html.indexOf(`function ${name}(`);
  assert.ok(at > 0, `the page has ${name}`);
  const start = html.lastIndexOf("\n", at) + 1; // keep "async"
  const src = html.slice(start);
  return src.slice(0, src.indexOf("\n    }\n") + 6);
}

// Every operation type Horizon has (stellar-base's Operation types).
const HORIZON_OPS = [
  "create_account", "payment", "path_payment_strict_receive", "manage_sell_offer", "create_passive_sell_offer",
  "set_options", "change_trust", "allow_trust", "account_merge", "inflation", "manage_data", "bump_sequence",
  "manage_buy_offer", "path_payment_strict_send", "create_claimable_balance", "claim_claimable_balance",
  "begin_sponsoring_future_reserves", "end_sponsoring_future_reserves", "revoke_sponsorship", "clawback",
  "clawback_claimable_balance", "set_trust_line_flags", "liquidity_pool_deposit", "liquidity_pool_withdraw",
  "invoke_host_function", "extend_footprint_ttl", "restore_footprint",
];

test("every operation has a name a person would use, and a sentence on what it does", () => {
  for (const type of HORIZON_OPS) {
    const name = W.opLabel(type);
    assert.ok(Object.prototype.hasOwnProperty.call(W.OPS, type), `${type} has a name`);
    assert.doesNotMatch(name, /_/, `${type}: no code name`);
    if (type.includes("_")) assert.notEqual(name.toLowerCase(), type.replace(/_/g, " "), `${type}: not just the code name`);
    assert.ok(name.length <= 18, `${type}: short enough for a badge (${name})`);
    assert.match(W.opHelp(type), /^[A-Z].{15,}\.$/, `${type}: a sentence`);
  }
  assert.equal(W.opLabel("path_payment_strict_send"), "Converted payment");
  assert.equal(W.opLabel("invoke_host_function"), "Smart contract");
  assert.equal(W.opLabel("create_account"), "New wallet");
  assert.equal(W.opLabel("manage_buy_offer"), "Buy order");
});

test("the row itself refines the name: a swap, a token added or removed", () => {
  const me = "GME";
  assert.equal(W.opLabel("path_payment_strict_send", { from: me, to: me }), "Swap");
  assert.equal(W.opLabel("path_payment_strict_receive", { from: me, to: me }), "Swap");
  assert.equal(W.opLabel("path_payment_strict_send", { from: me, to: "GYOU" }), "Converted payment");
  assert.equal(W.opLabel("path_payment_strict_send", { from: null, to: null }), "Converted payment");
  assert.equal(W.opLabel("change_trust", { limit: "922337203685.4775807" }), "Added token");
  assert.equal(W.opLabel("change_trust", { limit: "0.0000000" }), "Removed token");
  assert.equal(W.opLabel("change_trust", {}), "Token setting");
  assert.equal(W.opLabel("change_trust"), "Token setting");
});

test("a type it doesn't know still reads as words, and never as an inherited name", () => {
  assert.equal(W.opLabel("some_new_operation"), "Some new operation");
  assert.equal(W.opLabel(""), "Operation");
  assert.equal(W.opLabel(undefined), "Operation");
  assert.equal(W.opLabel("constructor"), "Constructor");
  assert.equal(W.opHelp("toString"), "");
  assert.equal(W.defiLabel("__proto__"), "Proto");
  assert.equal(W.defiHelp("hasOwnProperty"), "");
});

test("the badge HTML: the name, what it does and Stellar's name on hover, escaped", () => {
  assert.equal(
    W.opLabelHtml("payment"),
    '<span title="Sent a token from one wallet to another. Stellar&#39;s name: payment.">Payment</span>',
  );
  const odd = W.opLabelHtml('<img src=x onerror="alert(1)">_op');
  assert.doesNotMatch(odd, /<img/);
  assert.match(odd, /title="Stellar&#39;s name: &lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;_op\."/);
  assert.match(W.opLabelHtml("change_trust", { limit: "0" }), />Removed token<\/span>$/);
});

test("every kind of DeFi position the adapters report has a name and an explanation", () => {
  const dir = path.join(__dirname, "../lib/adapters");
  const kinds = new Set();
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".js"))) {
    for (const m of fs.readFileSync(path.join(dir, f), "utf8").matchAll(/\btype: "([a-z_]+)"/g)) kinds.add(m[1]);
  }
  kinds.delete("symbol"); // a token's field in sentora.js, not a position
  assert.ok(kinds.size >= 8, `found the adapters' kinds (${[...kinds]})`);
  for (const kind of kinds) {
    assert.ok(Object.prototype.hasOwnProperty.call(W.DEFI, kind), `${kind} has a name`);
    assert.doesNotMatch(W.defiLabel(kind), /_/);
    assert.match(W.defiHelp(kind), /^[A-Z].{10,}\.$/);
  }
  assert.equal(W.defiLabel("concentrated_lp"), "Price-range pool");
  assert.equal(W.defiLabel("lp"), "Liquidity pool");
  assert.equal(W.defiLabel("borrowing"), "Borrowed");
  assert.equal(W.defiLabel("new_kind"), "New kind");
});

test("a (?) is a button with the explanation in its label and its tooltip card", () => {
  assert.equal(W.tipHtml("nope"), "");
  assert.equal(W.tipHtml("toString"), "");
  for (const term of Object.keys(W.TERMS)) {
    const tip = W.tipHtml(term);
    const [title, note] = W.TERMS[term];
    assert.match(tip, /^<button type="button" class="help-tip" data-defi-tip="[^"]+" aria-label="[^"]+">\?<\/button>$/, term);
    assert.deepEqual(JSON.parse(unescape(tip.match(/data-defi-tip="([^"]+)"/)[1])), { title, note }, term);
    assert.equal(unescape(tip.match(/aria-label="([^"]+)"/)[1]), `${title}: ${note}`, term);
    assert.doesNotMatch(note, /_/, `${term}: no code names`);
  }
  // A quote in a note can't end the attribute.
  assert.match(W.tipHtml("reserve"), /can&#39;t be sent/);
});

test("the page loads the words before its own script, and the server serves them", async () => {
  const tag = html.indexOf('<script src="plain-words.js"></script>');
  assert.ok(tag > 0, "script tag");
  assert.ok(tag < html.indexOf("function renderHistory("), "loaded before the page script");
  const res = await request(app, "GET", "/plain-words.js");
  assert.equal(res.status, 200);
  assert.match(res.headers["content-type"], /javascript/);
});

test("every (?) the page asks for has an explanation", () => {
  const asked = [...html.matchAll(/PlainWords\.tipHtml\("([A-Za-z]+)"\)/g)].map((m) => m[1]);
  assert.ok(asked.length >= 6, `the page uses the tips (${asked})`);
  for (const term of asked) assert.ok(W.tipHtml(term), `${term} has a tip`);
});

test("the tooltip cards open on keyboard focus too, and Escape closes them", () => {
  const init = lift("initDefiTips");
  assert.match(init, /addEventListener\("focusin", \(e\) => \{[\s\S]*?closest\("\[data-defi-tip\]"\)[\s\S]*?if \(el\) show\(el\);/);
  assert.match(init, /addEventListener\("focusout", \(e\) => \{ if \(anchor && e\.target === anchor\) hide\(\); \}\)/);
  assert.match(init, /e\.key === "Escape" && anchor\) hide\(\)/);
});

/** initDefiTips with a fake page: its listeners, a (?) to point at, and a clock. */
function tips() {
  const at = html.indexOf("(function initDefiTips() {");
  const body = html.slice(at + "(function initDefiTips() {".length, html.indexOf("\n    })();", at));
  const on = {};
  const card = { style: {}, offsetWidth: 200, offsetHeight: 80, innerHTML: "" };
  const clock = { now: 1000 };
  const button = { getAttribute: () => JSON.stringify({ title: "Memo", note: "A note." }), getBoundingClientRect: () => ({ left: 10, top: 300, width: 15, bottom: 315 }) };
  new Function("document", "window", "escapeHtml", "Date", body)(
    { createElement: () => card, body: { appendChild() {} }, addEventListener: (type, fn) => { on[type] = fn; } },
    { addEventListener() {}, innerWidth: 400, scrollY: 0 },
    escapeHtml,
    { now: () => clock.now },
  );
  const on_ = (target) => ({ target: { closest: () => target }, preventDefault() {} });
  return {
    touch: () => on.touchstart({}),
    over: (target = button) => on.mouseover(on_(target)),
    click: (target = button) => on.click(on_(target)),
    wait: (ms) => { clock.now += ms; },
    shown: () => card.style.display === "block",
    text: () => card.innerHTML,
  };
}

test("a tap on a phone opens a (?), and a click on a computer still toggles it", () => {
  // A tap: mouseover, then the click straight after. The card stays open.
  const tap = tips();
  tap.touch(); tap.over(); tap.wait(30); tap.click();
  assert.ok(tap.shown(), "open after a tap");
  // A stray mouseover elsewhere just after (a touch laptop's cursor) leaves it open.
  tap.wait(100); tap.over(null);
  assert.ok(tap.shown(), "still open");
  assert.match(tap.text(), /Memo[\s\S]*A note\./);
  tap.wait(2000); tap.click();
  assert.ok(!tap.shown(), "a second tap closes it");
  tap.wait(2000); tap.click();
  assert.ok(tap.shown(), "and a third opens it again");
  tap.click(null);
  assert.ok(!tap.shown(), "a tap anywhere else closes it");
  // A mouse: hovering opens it; clicking a while later closes it.
  const mouse = tips();
  mouse.over();
  assert.ok(mouse.shown());
  mouse.wait(1500); mouse.click();
  assert.ok(!mouse.shown());
  // Moving the mouse off it closes it.
  mouse.over(); assert.ok(mouse.shown());
  mouse.over(null); assert.ok(!mouse.shown(), "closed when the mouse leaves");
});

test("the header and stats say it in words", () => {
  const src = lift("renderPortfolio");
  for (const old of ["Subentries:", "Token Types", "LP / DeFi", "classic LP", "Soroban Tokens", "Smart contract assets", "Available:", " in offers"]) {
    assert.ok(!src.includes(old), `no "${old}"`);
  }
  assert.match(src, /Account items: <span>\$\{d\.subentryCount\}<\/span>\$\{PlainWords\.tipHtml\("subentries"\)\}/);
  assert.match(src, /<div class="stat-label">DeFi\$\{PlainWords\.tipHtml\("defi"\)\}<\/div>/);
  assert.match(src, /\$\{lpShares\.length\} in Stellar pools\$\{sorobanDefi\.length \? `, \$\{sorobanDefi\.length\} in apps` : ""\}/);
  assert.match(src, /\$\{pricedTokens\.length\} with a price/);
  assert.match(src, /Contract Tokens\$\{PlainWords\.tipHtml\("contractToken"\)\}/);
  const tokens = lift("renderTokens");
  assert.ok(!/"Native"|"Soroban"|>Soroban<| avail</.test(tokens), "token rows in words");
  assert.match(tokens, /"Built into Stellar"/);
  assert.match(tokens, /<span class="soroban-badge" title="[^"]+">Contract<\/span>/);
  assert.match(tokens, / can send<\/div>/);
});

/** renderHistory, with what it calls stubbed: rows from `history`. */
function history(rows) {
  const p = new Function("env", `
    const { API_BASE, currentData, historyShowAll, escapeHtml, shortenAddr, PlainWords, loadJson, loadFailedHtml, historyExportBar, historyHiddenNote, lookalikeBadge, offerText, contractCallText, timeAgo } = env;
    let historyData = env.historyData;
    ${lift("renderHistory")}
    return { renderHistory };
  `)({
    API_BASE: "", currentData: { address: "GME" }, historyShowAll: false, escapeHtml, shortenAddr: (a) => String(a).slice(0, 4), PlainWords: W,
    loadJson: async () => { throw new Error("not called"); }, loadFailedHtml: () => "", historyExportBar: () => "", historyHiddenNote: () => "",
    lookalikeBadge: () => "", offerText: () => ({ details: "", amount: "" }), contractCallText: () => ({ details: "", amount: "" }), timeAgo: () => "now",
    historyData: { history: rows, hidden: {} },
  });
  const tab = { innerHTML: "" };
  return p.renderHistory(tab).then(() => tab.innerHTML);
}

test("History names each operation in words, with Stellar's name on hover", async () => {
  const out = await history([
    { type: "path_payment_strict_send", from: "GME", to: "GME", amount: "5", assetCode: "USDC", sourceAssetCode: "XLM", createdAt: "" },
    { type: "change_trust", assetCode: "AQUA", limit: "922337203685.4775807", createdAt: "" },
    { type: "change_trust", assetCode: "SPAM", limit: "0.0000000", createdAt: "" },
    { type: "set_options", createdAt: "" },
  ]);
  const badges = [...out.matchAll(/<div class="tx-type [a-z_]+"><span title="([^"]*)">([^<]+)<\/span><\/div>/g)].map((m) => m[2]);
  assert.deepEqual(badges, ["Swap", "Added token", "Removed token", "Wallet settings"]);
  assert.doesNotMatch(out, /path payment|change trust|set options|trustline for/);
  assert.match(out, /Can now hold <strong>AQUA<\/strong><button type="button" class="help-tip"/);
  assert.match(out, /Stopped holding <strong>SPAM<\/strong><button type="button" class="help-tip"/);
  // A row with no details of its own says what the operation does.
  assert.match(out, /<div class="tx-details">Changed the wallet&#39;s settings, such as who can sign for it or its home domain\.<\/div>/);
  assert.match(out, /title="[^"]*Stellar&#39;s name: set_options\."/);
});

test("an empty History tab says what will show there", async () => {
  const out = await history([]);
  assert.match(out, /^<div class="empty-state">No activity yet<div [^>]+>Payments, swaps and anything else this wallet sends or gets will show here\.<\/div><\/div>$/);
});

test("an empty DeFi tab names the apps it checked; a card's kind is in words", () => {
  const run = (data) => new Function("env", `
    let { currentData, escapeHtml, PlainWords, fmtUSD, fmt } = env;
    ${lift("renderDefi")}
    return renderDefi;
  `)({ currentData: data, escapeHtml, PlainWords: W, fmtUSD: (n) => `$${n}`, fmt: (n) => String(n) });
  const tab = { innerHTML: "" };
  run({ defiPositions: [], defiByPool: [], defiProtocols: [{ name: "Blend" }, { name: "Aquarius & <Co>" }] })(tab);
  assert.equal(tab.innerHTML, '<div class="empty-state">No DeFi positions<div style="margin-top:8px; font-size:13px">Nothing deposited, lent, borrowed, staked or locked in the apps we check: Blend, Aquarius &amp; &lt;Co&gt;.</div></div>');
  const src = lift("renderDefi");
  assert.match(src, /const typeLabel = escapeHtml\(PlainWords\.defiLabel\(pos\.type\)\);/);
  assert.match(src, /<div class="defi-type-badge \$\{pos\.type\}"\$\{typeHelp \? ` title="\$\{escapeHtml\(typeHelp\)\}"` : ""\}>\$\{typeLabel\}<\/div>/);
  assert.doesNotMatch(src, /pos\.type\.replace\(\/_\/g/);
});

test("an empty Claimable tab says what a claimable payment is", () => {
  const src = lift("renderClaimable");
  assert.match(src, /Nothing waiting to be claimed<div [^>]+>Tokens set aside for this wallet, that it has to accept before they arrive, show here\. Airdrops often come this way\.<\/div><\/div>/);
  assert.match(src, /\$\{cb\.claimants\.length\} wallets can claim it/);
  assert.doesNotMatch(src, /empty-state">No claimable balances|claimants`/);
});

test("All Wallets names the tab, not its key", () => {
  const run = (tab) => {
    const box = { innerHTML: "" };
    new Function("env", `
      const { document, portfolioData, currentAggTab, historyExportBar } = env;
      ${lift("renderAggTabContent")}
      renderAggTabContent();
    `)({ document: { getElementById: () => box }, portfolioData: { wallets: [] }, currentAggTab: tab, historyExportBar: () => "" });
    return box.innerHTML.replace(/\s+/g, " ").trim();
  };
  assert.equal(run("nfts"), '<div class="empty-state"> Select an individual wallet from the panel above to view its NFTs. </div>');
  assert.equal(run("claimable"), '<div class="empty-state"> Select an individual wallet from the panel above to view its claimable payments. </div>');
  assert.equal(run("transactions"), '<div class="empty-state"> Select an individual wallet from the panel above to view its transactions. </div>');
  assert.equal(run("history"), '<div class="empty-state"> Select an individual wallet from the panel above to view its recent history. </div>');
});

test("a wallet the network doesn't know: why a new address isn't there yet", () => {
  const src = lift("loadPortfolio");
  assert.match(src, /\$\{\/not found\/i\.test\(e\.message\) \? `\s*<p>A Stellar wallet only exists once someone has sent it at least 1 XLM\./);
});
