// The wallet page's History and NFTs tabs: a failed load says so, and the
// next visit to the tab tries again.
//
// Both tabs kept whatever the server answered. A 429 (the API's 60 requests
// a minute) or a 502 from Horizon came back as { error }, with no list, so
// History read "No transaction history" and NFTs "No NFTs detected". The
// answer was cached, so the tab stayed that way after the limit reset.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");

function lift(name) {
  const at = html.indexOf(`function ${name}(`);
  assert.ok(at > 0, `the page has ${name}`);
  const start = html.lastIndexOf("\n", at) + 1; // keep "async"
  const src = html.slice(start);
  return src.slice(0, src.indexOf("\n    }\n") + 6);
}

const escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** The page's functions, with a fake fetch: routes maps a URL ending to [status, body] (body a string: not JSON). */
function page(routes) {
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    const key = Object.keys(routes).find((k) => url.includes(k));
    const answer = typeof routes[key] === "function" ? routes[key]() : routes[key];
    if (answer instanceof Error) throw answer;
    const [status, body] = answer;
    return { ok: status >= 200 && status < 300, status, json: async () => (typeof body === "string" ? JSON.parse(body) : body) };
  };
  const src = ["loadJson", "loadFailedHtml", "renderHistory", "renderNfts"].map(lift).join("\n");
  const p = new Function("env", `
    const { API_BASE, currentData, historyShowAll, fetch, escapeHtml, shortenAddr, safeUrl, PlainWords } = env;
    let historyData = null, nftsData = null;
    ${src}
    return { loadJson, loadFailedHtml, renderHistory, renderNfts, state: () => ({ historyData, nftsData }) };
  `)({ API_BASE: "", currentData: { address: "GME" }, historyShowAll: false, fetch, escapeHtml, shortenAddr: (a) => String(a).slice(0, 4), safeUrl: (u) => u, PlainWords: require("../public/plain-words") });
  return { ...p, calls };
}

const RATE = [429, { error: "Rate limit exceeded — 60 requests per minute", retryAfterSeconds: 60 }];

test("loadJson: the data, or the server's reason", async () => {
  const p = page({ "/ok": [200, { a: 1 }], "/rate": RATE, "/html": [502, "<html>Bad gateway</html>"], "/notjson": [200, "oops"], "/down": new TypeError("Failed to fetch") });
  assert.deepEqual(await p.loadJson("/ok"), { a: 1 });
  await assert.rejects(p.loadJson("/rate"), { message: "Rate limit exceeded — 60 requests per minute" });
  await assert.rejects(p.loadJson("/html"), { message: "HTTP 502" });
  await assert.rejects(p.loadJson("/notjson"), { message: "HTTP 200" });
  await assert.rejects(p.loadJson("/down"), { message: "Failed to fetch" });
  assert.equal(p.loadFailedHtml("the history", "<b>busy</b>"), '<div class="error-banner">Couldn\'t load the history: &lt;b&gt;busy&lt;/b&gt;</div>');
  assert.equal(p.loadFailedHtml("the history", ""), '<div class="error-banner">Couldn\'t load the history.</div>');
});

test("History: a failed load shows why, isn't kept, and the next visit tries again", async () => {
  let answer = RATE;
  const p = page({ "/history": () => answer });
  const tab = { innerHTML: "" };
  await p.renderHistory(tab);
  assert.equal(tab.innerHTML, '<div class="error-banner">Couldn\'t load the history: Rate limit exceeded — 60 requests per minute</div>');
  assert.equal(p.state().historyData, null);
  assert.deepEqual(p.calls, ["/api/v1/account/GME/history?limit=30"]);

  answer = [200, { history: [], hidden: { dust: 0, claimable: 0 } }];
  await p.renderHistory(tab);
  assert.match(tab.innerHTML, /No activity yet/);
  await p.renderHistory(tab);
  assert.equal(p.calls.length, 2, "a good answer is kept");

  for (const [bad, shown] of [
    [[502, { error: "Couldn't read the history from Horizon. Try again in a minute." }], "Couldn't load the history: Couldn&#39;t read the history from Horizon. Try again in a minute."],
    [[502, "<html>"], "Couldn't load the history: HTTP 502"],
    [[200, { error: "no list" }], "Couldn't load the history."],
    [new TypeError("Failed to fetch"), "Couldn't load the history: Failed to fetch"],
  ]) {
    const q = page({ "/history": bad });
    const t = { innerHTML: "" };
    await q.renderHistory(t);
    assert.equal(t.innerHTML, `<div class="error-banner">${shown}</div>`);
  }
});

test("NFTs: each check that failed is named, the rest still shows, and failures are retried", async () => {
  let nfts = [500, { error: "Failed to fetch NFTs" }];
  let collectibles = [502, { error: "Failed to fetch collectibles" }];
  const p = page({ "/nfts": () => nfts, "/collectibles": () => collectibles });
  const tab = { innerHTML: "" };

  await p.renderNfts(tab);
  assert.equal(tab.innerHTML,
    '<div class="error-banner">Couldn\'t load classic Stellar assets (SEP-39): Failed to fetch NFTs</div>' +
    '<div class="error-banner">Couldn\'t load Soroban smart-contract collections (SEP-50): Failed to fetch collectibles</div>');

  nfts = [200, { nfts: [] }];
  await p.renderNfts(tab);
  assert.match(tab.innerHTML, /^<div class="error-banner">Couldn't load Soroban smart-contract collections \(SEP-50\): Failed to fetch collectibles<\/div>/);
  assert.match(tab.innerHTML, /No NFTs in this wallet\.[\s\S]*Checked classic Stellar assets \(SEP-39\)\./);
  assert.doesNotMatch(tab.innerHTML, /Checked[^<]*SEP-50/);
  assert.equal(p.calls.length, 4);

  collectibles = [200, { collections: [] }];
  await p.renderNfts(tab);
  assert.doesNotMatch(tab.innerHTML, /error-banner/);
  assert.match(tab.innerHTML, /Checked classic Stellar assets \(SEP-39\) and Soroban smart-contract collections \(SEP-50\)\./);
  assert.equal(p.calls.length, 6);
  await p.renderNfts(tab);
  assert.equal(p.calls.length, 6, "a complete answer is kept");
});

test("NFTs: what the other check found still shows under the failed one's note", async () => {
  const nft = { asset: { code: "SKULL1", issuer: "GISSUER", domain: "example.com" }, metadata: { name: "Skull #1" }, confidence: 0.8 };
  const p = page({ "/nfts": [200, { nfts: [nft] }], "/collectibles": RATE });
  const tab = { innerHTML: "" };
  await p.renderNfts(tab);
  assert.match(tab.innerHTML, /^<div class="error-banner">Couldn't load Soroban smart-contract collections \(SEP-50\): Rate limit exceeded — 60 requests per minute<\/div>/);
  assert.match(tab.innerHTML, /Classic Stellar NFTs[\s\S]*Skull #1/);
  assert.doesNotMatch(tab.innerHTML, /No NFTs in this wallet/);
});
