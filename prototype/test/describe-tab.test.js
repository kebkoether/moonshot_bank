// The Transactions tab leads each row with its sentence (lib/describe.js,
// sent by GET /api/v1/account/:address/history since #201). Under it,
// smaller: the operation's type, its exact amount, a contract call's function
// and contract, the look-alike tag, the time and a link to the transaction.
// The tooltip names the rule that wrote the sentence.
//
// These run the page's own functions, lifted from index.html, with a fake
// fetch (as tab-load-errors.test.js does).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
// Operation names in everyday words (public/plain-words.js).
const PlainWords = require("../public/plain-words");

function lift(name) {
  const at = html.indexOf(`function ${name}(`);
  assert.ok(at > 0, `the page has ${name}`);
  const start = html.lastIndexOf("\n", at) + 1; // keep "async"
  const src = html.slice(start);
  return src.slice(0, src.indexOf("\n    }\n") + 6);
}

const escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const ME = "GMEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAME";
const OTHER = "GOTHERBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBOTH";
const ROUTER = "CROUTERCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCRTR";
const HASH = "ab".repeat(32);
const twoHoursAgo = () => new Date(Date.now() - 2 * 3600_000 - 60_000).toISOString();

/** The tab's HTML for these history records, as the server sends them. */
async function tab(history) {
  const fns = ["loadJson", "loadFailedHtml", "renderHistory", "describedRow", "historyExportBar", "historyHiddenNote", "lookalikeBadge", "offerText", "contractCallText", "shortenAddr", "timeAgo"];
  const p = new Function("env", `
    const { API_BASE, currentData, historyShowAll, historyExport, HISTORY_EXPORT_HINT, fetch, escapeHtml, PlainWords } = env;
    let historyData = null;
    ${fns.map(lift).join("\n")}
    return { renderHistory };
  `)({
    API_BASE: "", currentData: { address: ME }, historyShowAll: false, historyExport: null, HISTORY_EXPORT_HINT: "hint",
    escapeHtml, PlainWords,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ history, hidden: { dust: 0, claimable: 0 } }) }),
  });
  const container = { innerHTML: "" };
  await p.renderHistory(container);
  return container.innerHTML;
}

const rows = (out) => out.split('<div class="tx-row').slice(1).map((r) => `<div class="tx-row${r}`);

test("a row leads with its sentence; type, exact amount, time and the transaction's link go under it", async () => {
  const [row] = rows(await tab([{
    id: "1", type: "payment", createdAt: twoHoursAgo(), transactionHash: HASH,
    from: ME, to: OTHER, amount: "12.5000000", assetCode: "US<b>DC", assetIssuer: null,
    description: "Sent 12.5 US<b>DC to GOTHER...BOTH", protocol: null, descriptionRule: "send",
  }]));
  assert.match(row, /^<div class="tx-row tx-described">/);
  // The sentence, escaped, with the rule in its tooltip.
  assert.ok(row.includes('<div class="tx-sentence" title="Written by the “send” rule">Sent 12.5 US&lt;b&gt;DC to GOTHER...BOTH</div>'), row);
  const meta = row.slice(row.indexOf('<div class="tx-meta">'));
  assert.ok(row.indexOf("tx-sentence") < row.indexOf("tx-meta"), "the sentence comes first");
  assert.ok(meta.includes('<span class="tx-type payment"><span title="Sent a token from one wallet to another. Stellar&#39;s name: payment.">Payment</span></span>'), meta);
  assert.ok(meta.includes('<span class="tx-meta-amount">12.5000000 US&lt;b&gt;DC</span>'), "the exact amount, escaped");
  assert.ok(meta.includes('<span class="tx-meta-time">2h ago</span>'));
  assert.ok(meta.includes(`<a class="tx-link" href="https://stellar.expert/explorer/public/tx/${HASH}" target="_blank" rel="noopener noreferrer"`));
  // The old details column says what the sentence says: not repeated.
  assert.ok(!row.includes("tx-details") && !row.includes("tx-meta-call") && !row.includes("<strong>to</strong>"));
});

test("a contract call keeps its function, contract and net amounts under the sentence", async () => {
  const [row] = rows(await tab([{
    id: "2", type: "invoke_host_function", createdAt: twoHoursAgo(), transactionHash: HASH,
    hostFunction: "invoke", contractId: ROUTER, contractFunction: "swap_chained",
    transfers: [
      { type: "transfer", assetCode: "EURC", assetIssuer: "GI", from: ME, to: ROUTER, amount: "200.0000000" },
      { type: "transfer", assetCode: "USDC", assetIssuer: "GI", from: ROUTER, to: ME, amount: "215.4794223" },
    ],
    description: "Swapped 200 EURC for 215.48 USDC on Aquarius", protocol: "Aquarius", descriptionRule: "amm-swap",
  }]));
  assert.ok(row.includes('<div class="tx-sentence" title="Written by the “amm-swap” rule">Swapped 200 EURC for 215.48 USDC on Aquarius</div>'));
  assert.ok(row.includes(`<span class="tx-meta-call">Called <strong>swap_chained</strong> on <span title="${ROUTER}">CROUTE...CRTR</span></span>`), row);
  assert.ok(row.includes('<span class="tx-meta-amount">−200.0000000 EURC · +215.4794223 USDC</span>'));
  assert.ok(row.includes(`<span class="tx-type default">${PlainWords.opLabelHtml("invoke_host_function")}</span>`));
  assert.match(row, /<span class="tx-type default"><span title="[^"]*Stellar&#39;s name: invoke_host_function\.">Smart contract<\/span><\/span>/);
});

test("fallback sentences are muted; possible spam and scams are marked; the look-alike tag stays", async () => {
  const base = { type: "payment", createdAt: twoHoursAgo(), transactionHash: HASH, from: OTHER, to: ME, amount: "1.0000000", assetCode: "XLM" };
  const out = await tab([
    { id: "3", type: "invoke_host_function", createdAt: twoHoursAgo(), transactionHash: HASH, hostFunction: "invoke", contractId: ROUTER, contractFunction: "settle", transfers: [],
      description: "Used a smart contract", descriptionRule: "fallback-contract" },
    { id: "4", ...base, amount: "0.0000100", description: "Possible spam: a tiny payment of 0.00001 XLM from GOTHER...BOTH", descriptionRule: "spam-dust" },
    { id: "5", ...base, lookalikeOf: "GOTHERZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZOTH",
      description: "Possible scam: 1 XLM from GOTHER...BOTH, a look-alike of GOTHER...ZOTH, an address you've paid", descriptionRule: "lookalike-in" },
    { id: "6", ...base, description: "Received 1 XLM from GOTHER...BOTH", descriptionRule: "receive" },
  ]);
  assert.equal(rows(out).length, 4, "one row per record");
  const [fallback, spam, scam, plain] = rows(out);
  assert.match(fallback, /<div class="tx-sentence muted" title="Written by the “fallback-contract” rule">/);
  assert.match(spam, /<div class="tx-sentence spam" /);
  assert.match(scam, /<div class="tx-sentence scam" /);
  assert.match(plain, /<div class="tx-sentence" /);
  assert.match(scam, /<span class="lookalike-badge" title="This address, GOTHER\w+, looks like GOTHERZ\w+, which this wallet paid/, "the tag, with both full addresses");
  assert.ok(!plain.includes("lookalike-badge"));
});

test("a record without a sentence keeps the old row; no link without a real transaction hash; no tooltip without a rule", async () => {
  const out = await tab([
    { id: "7", type: "payment", createdAt: twoHoursAgo(), transactionHash: HASH, from: ME, to: OTHER, amount: "3.0000000", assetCode: "XLM" },
    { id: "8", type: "payment", createdAt: twoHoursAgo(), transactionHash: `${HASH}"><img src=x>`, from: ME, to: OTHER, amount: "3.0000000", assetCode: "XLM",
      description: "Sent 3 XLM to GOTHER...BOTH" },
  ]);
  assert.equal(rows(out).length, 2, "one row per record");
  const [old, noLink] = rows(out);
  assert.match(old, /^<div class="tx-row">\s*<div class="tx-type payment"><span title="[^"]+">Payment<\/span><\/div>\s*<div class="tx-details"><strong>to<\/strong> GOTHER...BOTH<\/div>\s*<div class="tx-amount">3.0000000 XLM<\/div>/);
  assert.ok(!old.includes("tx-sentence"));
  assert.ok(noLink.includes('<div class="tx-sentence">Sent 3 XLM to GOTHER...BOTH</div>'), "no rule, no tooltip");
  assert.ok(!noLink.includes("tx-link") && !noLink.includes("<img"), "an odd hash isn't linked or written");
});

test("the row's layout: one column at every width, in the top-level styles", () => {
  // Top-level rules are indented 4 spaces, those in @media blocks 6.
  assert.match(html, /\n {4}\.tx-row\.tx-described \{ grid-template-columns: minmax\(0, 1fr\); gap: 6px; \}/);
  assert.match(html, /\n {4}\.tx-meta \{ display: flex; flex-wrap: wrap;/);
  // Words stay whole when the sentence wraps.
  assert.match(html, /\n {4}\.tx-sentence \{ color: var\(--text-primary\); overflow-wrap: break-word; \}/);
  assert.ok(!/\n {6}[^\n]*\.tx-described/.test(html), "no phone rule changes it");
});
