// An address that isn't a Stellar account gets a 400, on every account route.
//
// A one-character typo in a real address passes /^G[A-Z2-7]{55}$/ but not the
// checksum. Horizon answers it "400 Bad Request", which the wallet route
// turned into a 500, "Failed to fetch account data", and the public API into
// a 500 "Bad Request". The history database's routes answered an empty 200
// for anything, "GBAD" included. An account that doesn't exist got a 500
// "Not Found" from the public API (the wallet route's 404 was right).

const { request } = require("./helpers");

const test = require("node:test");
const assert = require("node:assert/strict");
const { Keypair, StrKey } = require("@stellar/stellar-sdk");

const { app, __setTestDeps } = require("../server.js");
const { isAccountAddress } = require("../lib/account-address");

const REAL = Keypair.random().publicKey();
// The last character is all checksum (56 × 5 bits = 35 bytes, the last 2 the
// CRC), so changing it always breaks the checksum.
const TYPO = REAL.slice(0, -1) + (REAL.endsWith("A") ? "B" : "A");
const BAD = ["GBAD", TYPO, REAL.toLowerCase(), "M" + REAL.slice(1), `${REAL}A`, ` ${REAL}`, `${REAL} `];

let horizonCalls = 0;
let loadAccount = async () => { throw new Error("not set"); };
__setTestDeps({
  getHorizon: () => {
    horizonCalls++;
    return {
      loadAccount: (a) => loadAccount(a),
      operations: () => ({ forAccount: () => { throw new Error("must not be reached"); } }),
    };
  },
});
test.beforeEach(() => { horizonCalls = 0; });

// The API allows 60 requests a minute per IP; this file sends more, so each
// comes from its own (the server trusts one proxy hop's X-Forwarded-For).
let n = 0;
const get = (url) => request(app, "GET", url, { headers: { "X-Forwarded-For": `198.51.100.${++n % 250}` } });

test("the check: a G address with its checksum, nothing else", () => {
  assert.ok(/^G[A-Z2-7]{55}$/.test(TYPO), "the typo passes the old pattern");
  assert.equal(StrKey.isValidEd25519PublicKey(TYPO), false);
  assert.equal(isAccountAddress(REAL), true);
  for (const s of [...BAD, "", null, undefined, 42, [REAL]]) assert.equal(isAccountAddress(s), false, String(s));
});

const ROUTES = [
  "/api/v1/account/:a",
  "/api/v1/account/:a/history?limit=30",
  "/api/v1/account/:a/history/export",
  "/api/v1/account/:a/claimable",
  "/api/v1/account/:a/nfts",
  "/api/v1/account/:a/collectibles",
  "/api/v1/account/:a/defi",
  "/api/v1/account/:a/soroban/CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA",
  "/api/v1/account/:a/portfolio-history?range=30d",
  "/api/v1/account/:a/token-history/XLM",
  "/api/v1/account/:a/snapshot-at?date=2026-11-01T00:00:00Z",
  "/api/v1/public/account/:a",
  "/api/v1/public/account/:a/history?range=30d",
  "/api/v1/public/account/:a/snapshot?date=2026-11-01T00:00:00Z",
];

test("every account route answers 400 'Invalid Stellar address' for a bad or mistyped one, before reading anything", async () => {
  for (const route of ROUTES) {
    for (const a of BAD) {
      const res = await get(route.replace(":a", encodeURIComponent(a)));
      assert.equal(res.status, 400, `${route} with ${JSON.stringify(a)}: ${res.raw}`);
      assert.deepEqual(res.body, { error: "Invalid Stellar address" }, route);
    }
  }
  assert.equal(horizonCalls, 0);
});

test("a real address still gets through", async () => {
  for (const route of ["/api/v1/account/:a/portfolio-history?range=30d", "/api/v1/public/account/:a/history?range=30d"]) {
    const res = await get(route.replace(":a", REAL));
    assert.equal(res.status, 200, `${route}: ${res.raw}`);
    assert.equal(res.body.address, REAL);
  }
  const snap = await get(`/api/v1/public/account/${REAL}/snapshot?date=2026-11-01T00:00:00Z`);
  assert.equal(snap.status, 200, snap.raw);
  assert.equal(snap.body.found, false);
});

test("the public API: an account the network doesn't have is a 404; other failures a 500 without the error's text", async () => {
  // Horizon's NotFoundError, as the SDK throws it for an unfunded account.
  loadAccount = async () => { throw Object.assign(new Error("Not Found"), { response: { status: 404 } }); };
  let res = await get(`/api/v1/public/account/${REAL}`);
  assert.equal(res.status, 404, res.raw);
  assert.deepEqual(res.body, { error: "Account not found on Stellar network" });
  assert.equal(horizonCalls, 1);

  loadAccount = async () => { throw new Error("connect ECONNREFUSED 10.1.2.3:8000"); };
  const logged = [];
  const { error } = console;
  console.error = (...a) => logged.push(a.join(" "));
  try {
    res = await get(`/api/v1/public/account/${REAL}`);
  } finally {
    console.error = error;
  }
  assert.equal(res.status, 500, res.raw);
  assert.deepEqual(res.body, { error: "Failed to fetch account data" });
  assert.ok(logged.some((l) => l.includes("10.1.2.3")), "the error is logged on the server");
});
