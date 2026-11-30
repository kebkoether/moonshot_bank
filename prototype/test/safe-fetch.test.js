// The server fetches two kinds of URL that anyone can set: an issuer's
// home_domain (the NFTs tab reads its stellar.toml) and an NFT's token_uri
// (the collectibles tab reads its metadata). Both went through plain fetch()
// with redirects followed, so they could be pointed at the server's own
// network: localhost, 10.x, 169.254.169.254, Railway's private fd12::/16.
// lib/safe-fetch.js only reaches the public internet.

require("./helpers");

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const safeFetch = require("../lib/safe-fetch");
const { createPublicFetch, isPublicAddress } = safeFetch;

const refused = (p) => assert.rejects(p, (e) => e.code === "ENOTPUBLIC");

test("public and non-public addresses", () => {
  for (const a of ["8.8.8.8", "104.18.7.25", "11.0.0.0", "100.63.255.255", "172.32.0.0", "192.169.0.0",
    "223.255.255.255", "2606:4700::1111", "2a00:1450:4001::1", "::ffff:8.8.8.8"]) {
    assert.equal(isPublicAddress(a), true, a);
  }
  for (const a of ["0.0.0.0", "10.1.2.3", "100.64.0.1", "127.0.0.1", "169.254.169.254", "172.16.0.1",
    "172.31.255.255", "192.168.1.1", "198.18.0.1", "224.0.0.1", "255.255.255.255", "::", "::1",
    "::ffff:127.0.0.1", "::ffff:169.254.169.254", "64:ff9b::7f00:1", "2002:7f00:1::1", "fc00::1",
    "fd12:3456::1", "fe80::1", "ff02::1", "localhost", ""]) {
    assert.equal(isPublicAddress(a), false, a);
  }
});

test("refused before any lookup or connection: http, credentials, another port, a private IP in the URL", async () => {
  const f = createPublicFetch({ resolve: () => assert.fail("no lookup expected") });
  for (const u of [
    "http://example.com/x", "ftp://example.com/x", "file:///etc/passwd", "not a url",
    "https://user:pw@example.com/", "https://example.com:8443/", "https://example.com:80/",
    "https://127.0.0.1/", "https://127.1/", "https://0x7f000001/", "https://2130706433/",
    "https://10.0.0.5/", "https://169.254.169.254/latest/meta-data/",
    "https://[::1]/", "https://[::ffff:127.0.0.1]/", "https://[fd12::1]/",
  ]) await refused(f(u));
});

test("a host that resolves to a non-public address is refused, even if another of its addresses is public", async () => {
  const to = (...addrs) => createPublicFetch({
    resolve: (_h, cb) => cb(null, addrs.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }))),
  });
  await refused(to("10.0.0.5")("https://internal.example/"));
  await refused(to("8.8.8.8", "127.0.0.1")("https://mixed.example/"));
  await refused(to("fd12::1")("https://svc.railway.internal/"));
  await refused(to()("https://nothing.example/"));
  // The real resolver: localhost is 127.0.0.1.
  await refused(safeFetch.publicFetch("https://localhost/.well-known/stellar.toml"));
});

// A local server stands in for the internet. 127.0.0.1 plays a public address
// and 127.0.0.2 a private one; pub.test and priv.test resolve to them.
async function withServer(handler, fn) {
  const hits = [];
  const server = http.createServer((req, res) => { hits.push(req.url); handler(req, res); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const lookups = {};
  const f = createPublicFetch({
    allowHttp: true,
    isPublic: (a) => a === "127.0.0.1",
    resolve: (host, cb) => {
      lookups[host] = (lookups[host] || 0) + 1;
      if (host === "pub.test") return cb(null, [{ address: "127.0.0.1", family: 4 }]);
      if (host === "priv.test") return cb(null, [{ address: "127.0.0.2", family: 4 }]);
      // A name that answers public once, then private (DNS rebinding).
      if (host === "rebind.test") {
        const address = lookups[host] === 1 ? "127.0.0.1" : "127.0.0.2";
        return cb(null, [{ address, family: 4 }]);
      }
      cb(Object.assign(new Error("ENOTFOUND " + host), { code: "ENOTFOUND" }));
    },
  });
  try { await fn({ f, base: `http://pub.test:${port}`, port, hits, lookups }); }
  finally { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
}

test("a public URL is fetched, and the result is a normal Response", async () => {
  await withServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ name: "Meridian #1", image: "https://img.example/1.png" }));
  }, async ({ f, base }) => {
    const r = await f(`${base}/meta.json`);
    assert.equal(r.ok, true);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "application/json");
    assert.deepEqual(await r.json(), { name: "Meridian #1", image: "https://img.example/1.png" });
  });
});

test("redirects are checked at every hop, and limited to 3", async () => {
  await withServer((req, res) => {
    const port = req.socket.localPort;
    const go = (to) => { res.statusCode = 302; res.setHeader("location", to); res.end(); };
    if (req.url === "/to-private-name") return go(`http://priv.test:${port}/secret`);
    if (req.url === "/to-private-ip") return go(`http://127.0.0.2:${port}/secret`);
    if (req.url === "/to-https-internal") return go("https://169.254.169.254/latest/meta-data/");
    if (req.url === "/to-relative") return go("/final");
    if (req.url === "/no-location") { res.statusCode = 301; return res.end(); }
    const m = /^\/hop(\d)$/.exec(req.url);
    if (m) return go(Number(m[1]) > 0 ? `/hop${Number(m[1]) - 1}` : "/final");
    if (req.url === "/rebind") return go(`http://rebind.test:${port}/secret`);
    res.end("ok");
  }, async ({ f, base, port, hits, lookups }) => {
    await refused(f(`${base}/to-private-name`));
    await refused(f(`${base}/to-private-ip`));
    await refused(f(`${base}/to-https-internal`));
    assert.ok(!hits.includes("/secret"));
    assert.equal(await (await f(`${base}/to-relative`)).text(), "ok");
    await assert.rejects(f(`${base}/no-location`), /without a Location/);
    assert.equal(await (await f(`${base}/hop2`)).text(), "ok");   // 3 redirects
    await assert.rejects(f(`${base}/hop3`), /more than 3 redirects/);
    // The address checked is the address connected to: one lookup per
    // connection, inside the connection. (A check by a separate lookup before
    // fetch() would do two, and a name answering public then private would
    // pass the check and connect inside.) The next connection looks it up
    // again, now private: refused.
    assert.equal(await (await f(`http://rebind.test:${port}/plain`)).text(), "ok");
    assert.equal(lookups["rebind.test"], 1);
    await refused(f(`${base}/rebind`));
    assert.equal(lookups["rebind.test"], 2);
    assert.ok(!hits.includes("/secret"));
  });
});

test("a body over the cap is refused, declared or not, and a slow server times out", async () => {
  await withServer((req, res) => {
    if (req.url === "/declared") { res.setHeader("content-length", "5000"); return res.end("x".repeat(5000)); }
    if (req.url === "/streamed") { res.write("x".repeat(3000)); return setTimeout(() => res.end("x".repeat(3000)), 10); }
    // Never answers; drops the connection after 1.5 s, so a fetch without its
    // own timeout fails with the wrong error here instead of hanging.
    if (req.url === "/hang") return setTimeout(() => req.socket.destroy(), 1500);
    res.end("x".repeat(1000));
  }, async ({ f, base }) => {
    await assert.rejects(f(`${base}/declared`, { maxBytes: 4096 }), /over 4096 bytes/);
    await assert.rejects(f(`${base}/streamed`, { maxBytes: 4096 }), /over 4096 bytes/);
    assert.equal((await (await f(`${base}/small`, { maxBytes: 4096 })).text()).length, 1000);
    const t0 = Date.now();
    await assert.rejects(f(`${base}/hang`, { timeoutMs: 300 }), /timed out/);
    assert.ok(Date.now() - t0 < 1000);
  });
});

// ── The two callers ─────────────────────────────────────────────────────────

function fakeHorizon(homeDomain) {
  // An asset record readable both with Horizon's old flat fields and its
  // current split ones.
  const rec = {
    amount: "1.0000000", num_accounts: 1,
    balances: { authorized: "1.0000000", authorized_to_maintain_liabilities: "0.0000000", unauthorized: "0.0000000" },
    accounts: { authorized: 1, authorized_to_maintain_liabilities: 0, unauthorized: 0 },
    claimable_balances_amount: "0.0000000", liquidity_pools_amount: "0.0000000", contracts_amount: "0.0000000",
    flags: {}, _links: { toml: { href: "" } },
  };
  const chain = { forCode: () => chain, forIssuer: () => chain, limit: () => chain, call: async () => ({ records: [rec] }) };
  return { assets: () => chain, loadAccount: async () => ({ home_domain: homeDomain }) };
}
const nftBalance = (issuer) => ({ asset_type: "credit_alphanum12", asset_code: "ART" + issuer.slice(1, 4), asset_issuer: issuer, balance: "1.0000000" });
const ISSUER = "GCRYUGD5NVARGXT56XEZI5CIFCQETYHAPQQTHO2O3IQZTHDH4LATMYWC";
const ISSUER2 = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";

test("the NFTs tab fetches an issuer's stellar.toml through the guard, and a private home_domain gets nothing", async (t) => {
  const { resolveNfts } = require("../lib/nft-resolver");
  t.mock.method(globalThis, "fetch", async () => assert.fail("plain fetch() used"));
  const real = safeFetch.publicFetch;
  const calls = [];
  const outcomes = [];
  t.mock.method(safeFetch, "publicFetch", async (url, opts) => {
    calls.push({ url, opts });
    if (url.startsWith("https://issuer.example/")) {
      return new Response(`[[CURRENCIES]]\ncode="ART${ISSUER.slice(1, 4)}"\nissuer="${ISSUER}"\nname="Art"\n`, { status: 200 });
    }
    return real(url, opts).catch((e) => { outcomes.push(e.code); throw e; });
  });
  const found = await resolveNfts(fakeHorizon("issuer.example"), [nftBalance(ISSUER)]);
  assert.deepEqual(calls, [{ url: "https://issuer.example/.well-known/stellar.toml", opts: { timeoutMs: 4000, maxBytes: 256 * 1024 } }]);
  assert.equal(found.length, 1);

  // An issuer whose home_domain is localhost: the real guard refuses it and
  // the asset is classified without a toml, as when a toml is missing.
  calls.length = 0;
  outcomes.length = 0;
  await resolveNfts(fakeHorizon("localhost"), [nftBalance(ISSUER2)]);
  assert.deepEqual(calls.map((c) => c.url), ["https://localhost/.well-known/stellar.toml"]);
  assert.deepEqual(outcomes, ["ENOTPUBLIC"]);
});

test("the collectibles tab fetches token_uri through the guard; Freighter's own API is unchanged", async (t) => {
  const { resolveSorobanCollectibles } = require("../lib/collectibles-resolver");
  const plain = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    plain.push(String(url));
    return new Response(JSON.stringify({ data: { collections: [{ collection: {
      address: "CCOLLECTION", name: "Test", symbol: "TST",
      collectibles: [
        { owner: "G", token_id: "1", token_uri: "https://meta.example/1.json" },
        { owner: "G", token_id: "2", token_uri: "https://169.254.169.254/latest/meta-data/" },
        { owner: "G", token_id: "3", token_uri: "http://meta.example/3.json" },
      ],
    } }] } }), { status: 200, headers: { "content-type": "application/json" } });
  });
  const real = safeFetch.publicFetch;
  const guarded = [];
  const outcomes = [];
  t.mock.method(safeFetch, "publicFetch", async (url, opts) => {
    guarded.push({ url, opts });
    if (url === "https://meta.example/1.json") {
      return new Response(JSON.stringify({ name: "One", image: "https://img.example/1.png" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return real(url, opts).catch((e) => { outcomes.push(e.code); throw e; });
  });
  const out = await resolveSorobanCollectibles(ISSUER);
  assert.deepEqual(plain, ["https://freighter-backend-v2.stellar.org/api/v1/collectibles?network=PUBLIC"]);
  assert.deepEqual(guarded.map((g) => g.url).sort(), [
    "http://meta.example/3.json", "https://169.254.169.254/latest/meta-data/", "https://meta.example/1.json",
  ]);
  assert.ok(guarded.every((g) => g.opts.timeoutMs === 5000 && g.opts.maxBytes === 512 * 1024));
  const byId = Object.fromEntries(out.collections[0].items.map((i) => [i.tokenId, i.metadata]));
  assert.equal(byId["1"].name, "One");
  assert.equal(byId["2"], null);
  assert.equal(byId["3"], null);
  assert.deepEqual(outcomes, ["ENOTPUBLIC", "ENOTPUBLIC"]);
});

test("no plain fetch() of a chosen URL is left in either resolver", () => {
  const nft = fs.readFileSync(path.join(__dirname, "../lib/nft-resolver.js"), "utf8");
  assert.doesNotMatch(nft, /\bfetch\(/);
  const col = fs.readFileSync(path.join(__dirname, "../lib/collectibles-resolver.js"), "utf8");
  // The only plain fetch is fetchWithTimeout, used only for Freighter's API.
  assert.equal((col.match(/fetchWithTimeout\(/g) || []).length, 2); // definition + the Freighter call
  assert.match(col, /resp = await fetchWithTimeout\(url, FREIGHTER_TIMEOUT_MS,/);
});
