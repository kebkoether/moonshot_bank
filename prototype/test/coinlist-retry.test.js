// CoinGecko's coin list (lib/token-price-map.js) after a failed refresh.
//
// Every price lookup calls _maybeRefresh(). A refresh that failed (a 429, a
// 5xx, no answer) left the last refresh time as it was, so the next lookup
// started another full-list request right away: 100 requests in 2 seconds of
// a wallet load, which kept the server's IP rate-limited at CoinGecko and so
// blanked /simple/price too. Now the next try waits a minute, then twice as
// long each time up to an hour (or what Retry-After asks, up to an hour), and
// a request or body that hangs is given up on after 60 seconds instead of
// holding the shared refresh until a restart.

require("./helpers");

const test = require("node:test");
const assert = require("node:assert/strict");
const { StrKey } = require("@stellar/stellar-sdk");

const map = require("../lib/token-price-map");
const NEW_TOKEN = StrKey.encodeContract(Buffer.alloc(32, 77)); // made up

let answer; // () => a fetch answer, or a promise of one
let listRequests;
const realFetch = global.fetch;
global.fetch = async (url, opts = {}) => {
  if (!String(url).includes("/coins/list")) throw new Error(`unexpected fetch ${url}`);
  listRequests.push(opts.signal || null);
  return answer(opts);
};
test.after(() => { global.fetch = realFetch; });
const refused = (status = 429, retryAfter = null) => () => ({
  ok: false, status, headers: { get: (h) => (h.toLowerCase() === "retry-after" ? retryAfter : null) }, json: async () => ({}),
});
const listed = (coins) => () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => coins });
const settle = () => new Promise((r) => setTimeout(r, 5));

let now;
test.beforeEach((t) => {
  map._resetForTests();
  listRequests = [];
  now = Date.UTC(2027, 0, 2, 12, 0, 0);
  t.mock.method(Date, "now", () => now);
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "log", () => {});
});
const MIN = 60_000;
/** Lookups at `now`: how many list requests they started. */
async function lookups(n = 1) {
  const before = listRequests.length;
  for (let i = 0; i < n; i++) map._maybeRefresh();
  await settle();
  return listRequests.length - before;
}

test("a refused refresh isn't asked again on every lookup: a minute, then doubling up to an hour", async () => {
  answer = refused(429);
  assert.equal(await lookups(100), 1, "100 lookups, one request (main: one per lookup)");
  assert.equal(map.stats().failedRefreshes, 1);
  assert.equal(map.stats().nextTryInMs, MIN);

  now += MIN - 1000;
  assert.equal(await lookups(10), 0);
  now += 1000;
  assert.equal(await lookups(10), 1, "a minute later");
  // 2, 4, 8, 16, 32 minutes, then an hour at most.
  for (const wait of [2, 4, 8, 16, 32, 60, 60]) {
    now += wait * MIN - 1000;
    assert.equal(await lookups(5), 0, `not before ${wait} min`);
    now += 1000;
    assert.equal(await lookups(5), 1, `after ${wait} min`);
  }
  assert.equal(map.stats().failedRefreshes, 9);

  // A 5xx and a network error count the same.
  map._resetForTests();
  answer = refused(503);
  assert.equal(await lookups(20), 1);
  map._resetForTests();
  answer = () => { throw new Error("getaddrinfo ENOTFOUND api.coingecko.com"); };
  assert.equal(await lookups(20), 1);
  assert.equal(map.stats().nextTryInMs, MIN);
});

test("Retry-After is followed (up to an hour); a good refresh resets the wait", async () => {
  answer = refused(429, "600");
  assert.equal(await lookups(), 1);
  now += 10 * MIN - 1000;
  assert.equal(await lookups(), 0, "ten minutes asked, not one");
  now += 1000;
  answer = refused(429, new Date(now + 15 * MIN).toUTCString());
  assert.equal(await lookups(), 1);
  assert.equal(map.stats().nextTryInMs, 15 * MIN, "an HTTP date works too");
  now += 15 * MIN;
  answer = refused(429, String(24 * 60 * 60));
  assert.equal(await lookups(), 1);
  assert.equal(map.stats().nextTryInMs, 60 * MIN, "a day asked: an hour at most");

  now += 60 * MIN;
  answer = listed([{ id: "new-token", symbol: "new", platforms: { stellar: NEW_TOKEN } }]);
  assert.equal(await lookups(), 1);
  assert.equal(map.lookupSoroban(NEW_TOKEN), "new-token");
  assert.equal(map.stats().failedRefreshes, 0);
  assert.equal(map.stats().nextTryInMs, 0);
  now += 6 * 60 * MIN - 1000;
  assert.equal(await lookups(10), 0, "the usual six hours");
  now += 2000;
  answer = refused(429);
  assert.equal(await lookups(10), 1);
  assert.equal(map.stats().nextTryInMs, MIN, "the wait starts again at a minute");
});

test("a request or a list body that hangs is given up on after 60 seconds; a non-list answer fails", async (t) => {
  const asked = [];
  t.mock.method(AbortSignal, "timeout", (ms) => {
    asked.push(ms);
    const c = new AbortController();
    setTimeout(() => c.abort(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" })), 10);
    return c.signal;
  });
  const aborted = (signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));

  answer = ({ signal }) => aborted(signal); // no answer at all
  map._maybeRefresh();
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(asked, [60_000]);
  assert.equal(map.stats().failedRefreshes, 1, "given up on, so it can be tried again");

  now += MIN;
  answer = () => ({ ok: true, status: 200, headers: { get: () => null }, json: () => new Promise(() => {}) }); // a body that never comes
  map._maybeRefresh();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(map.stats().failedRefreshes, 2);
  now += 2 * MIN;
  answer = listed({ error: "rate limited" });
  assert.equal(await lookups(), 1);
  assert.equal(map.stats().failedRefreshes, 3, "an object, not the list");
  assert.equal(map.stats().lastRefreshTs, 0);
});
