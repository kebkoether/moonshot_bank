// Soroswap's pair list (lib/soroswap-pairs.js), shared by LP Discovery and
// the DeFi tab's Soroswap card.
//
// Both used to read all_pairs(0..n-1) on their own and drop any pair whose
// read failed (after one 429 retry), then keep that shorter list for an hour:
// a wallet's position in a dropped pair didn't show, the card counted one
// pool fewer, and nothing said so. Now the list is complete or not used: a
// pair that can't be read fails the refresh (the complete list read before
// is served, and the refresh tried again in a minute; with none, it throws),
// each pair read is kept (the factory only adds pairs), and callers at the
// same moment share one refresh.

require("./helpers");

const test = require("node:test");
const assert = require("node:assert/strict");
const { Address, StrKey, nativeToScVal, scValToNative } = require("@stellar/stellar-sdk");

const FACTORY = "CA4HEQTL2WPEUYKYKCDOHCDNIV4QHNJ7EL4J4NQ6VADP7SYHVRYZ7AW2";
const XLM = "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA";
const USDC = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";
const PAIRS = [1, 2, 3, 4].map((n) => StrKey.encodeContract(Buffer.alloc(32, n))); // made up
const USER = "GDSS4AQCDL7DF5FJO5RWNZUDTGIXFQNQW673CHXEPVH7HEBTCEA6WVOQ";
const rateLimited = () => Object.assign(new Error("Request failed with status code 429"), { response: { status: 429 } });

// ── A fake Soroban RPC ─────────────────────────────────────────────────────
let length;          // all_pairs_length
let failing;         // Map: "method@index-or-contract" -> how many more times it fails (Infinity: always)
let pairAnswer;      // i -> what all_pairs(i) answers (default: PAIRS[i] as an Address)
let asked;           // every call, as "method@index-or-contract"
function reset() {
  length = 3;
  failing = new Map();
  pairAnswer = (i) => new Address(PAIRS[i]).toScVal();
  asked = [];
}
reset();
const fails = (key) => {
  const left = failing.get(key);
  if (!left) return false;
  failing.set(key, left - 1);
  return true;
};
const rpc = require("../lib/soroban-rpc");
rpc.simulateContractCall = async (contract, method, args = []) => {
  const key = contract === FACTORY && method === "all_pairs" ? `all_pairs@${scValToNative(args[0])}` : `${method}@${contract.slice(0, 4)}`;
  asked.push(key);
  if (fails(key) || fails(method)) throw rateLimited();
  if (contract === FACTORY && method === "all_pairs_length") return typeof length === "number" ? nativeToScVal(length, { type: "u32" }) : nativeToScVal(length);
  if (contract === FACTORY && method === "all_pairs") return pairAnswer(Number(scValToNative(args[0])));
  if (PAIRS.includes(contract)) {
    if (method === "token_0") return new Address(XLM).toScVal();
    if (method === "token_1") return new Address(USDC).toScVal();
    if (method === "total_supply") return nativeToScVal(1000n, { type: "i128" });
    // 20,000,000 XLM and 2,000,000 USDC: past the card's $250,000 floor.
    if (method === "get_reserves") return nativeToScVal([200_000_000_000_000n, 20_000_000_000_000n], { type: ["i128", "i128"] });
  }
  if ((contract === XLM || contract === USDC) && method === "decimals") return nativeToScVal(7, { type: "u32" });
  throw new Error(`unexpected ${method} on ${contract.slice(0, 6)}`);
};
// The wallet holds half of the second pair.
rpc.getTokenBalanceStrict = async (pair) => (pair === PAIRS[1] ? "500" : "0");
rpc.getTokenMetadata = async (c) => ({ name: c === XLM ? "native" : "USDC", symbol: c === XLM ? "native" : "USDC", decimals: 7 });
const pricing = require("../lib/pricing-engine");
pricing.priceSorobanToken = async (c) => ({ usd: c === XLM ? 0.1 : 1, source: "test" });
// The slower second pass waits 0.5-1 s: not here.
const realSetTimeout = global.setTimeout;
global.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms >= 500 && ms <= 1000 ? 0 : ms, ...rest);
test.after(() => { global.setTimeout = realSetTimeout; });

const pairsLib = require("../lib/soroswap-pairs");
const { soroswapPairAddresses } = pairsLib;
const lp = require("../lib/adapters/lp-discovery");
const explorer = require("../lib/defi-explorer");

let now;
test.beforeEach((t) => {
  reset();
  pairsLib._resetForTests();
  explorer._resetForTests();
  now = Date.UTC(2026, 11, 30, 12, 0, 0);
  t.mock.method(Date, "now", () => now);
});
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const count = (key) => asked.filter((k) => k === key).length;

test("the list: every pair in order, or a throw; reads already made aren't asked again", async () => {
  failing.set("all_pairs@1", Infinity);
  await assert.rejects(soroswapPairAddresses(), /^Error: Soroswap's pair list couldn't be read: 1 of 3 all_pairs reads failed \(Request failed with status code 429\)$/);
  assert.equal(count("all_pairs@1"), 2, "a slower second pass");
  assert.equal(count("all_pairs@0"), 1);

  failing.clear();
  asked = [];
  assert.deepEqual(await soroswapPairAddresses(), PAIRS.slice(0, 3));
  assert.deepEqual(asked, ["all_pairs_length@CA4H", "all_pairs@1"], "pairs 0 and 2 were kept");

  asked = [];
  now += 59 * MINUTE;
  assert.deepEqual(await soroswapPairAddresses(), PAIRS.slice(0, 3));
  assert.deepEqual(asked, [], "nothing asked within the hour");

  // A read that fails once is found on the second pass.
  length = 4;
  failing.set("all_pairs@3", 1);
  now += 2 * MINUTE;
  assert.deepEqual(await soroswapPairAddresses(), PAIRS);
  assert.deepEqual(asked, ["all_pairs_length@CA4H", "all_pairs@3", "all_pairs@3"], "only the new pair, twice");
});

test("a refresh that fails serves the complete list read before, and is tried again a minute later", async () => {
  await soroswapPairAddresses();
  length = 4;
  failing.set("all_pairs@3", Infinity);
  now += HOUR + MINUTE;
  asked = [];
  assert.deepEqual(await soroswapPairAddresses(), PAIRS.slice(0, 3), "the older list, complete as of its hour");
  asked = [];
  now += 30_000;
  await soroswapPairAddresses();
  assert.deepEqual(asked, [], "not asked again for a minute");
  now += 31_000;
  failing.clear();
  assert.deepEqual(await soroswapPairAddresses(), PAIRS);
  assert.deepEqual(asked, ["all_pairs_length@CA4H", "all_pairs@3"]);

  // The length itself can't be read: the same.
  failing.set("all_pairs_length", Infinity);
  now += HOUR + MINUTE;
  assert.deepEqual(await soroswapPairAddresses(), PAIRS);
  // The server's warm-up (every 50 minutes) asks now, not after the hour.
  failing.clear();
  length = 3; // not a real factory's doing: a shorter answer is taken as it comes
  asked = [];
  assert.deepEqual(await lp.warmSoroswapUniverse(), PAIRS.slice(0, 3));
  assert.deepEqual(asked, ["all_pairs_length@CA4H"]);
});

test("an answer that isn't a contract fails like a read; an empty factory is an empty list; one refresh at a time", async () => {
  pairAnswer = (i) => (i === 2 ? nativeToScVal(USER, { type: "string" }) : new Address(PAIRS[i]).toScVal());
  await assert.rejects(soroswapPairAddresses(), /1 of 3 all_pairs reads failed \(all_pairs\(2\) answered GDSS4AQC/);

  pairsLib._resetForTests();
  length = "many";
  await assert.rejects(soroswapPairAddresses(), /all_pairs_length answered NaN/);

  pairsLib._resetForTests();
  length = 0;
  assert.deepEqual(await soroswapPairAddresses(), []);
  asked = [];
  assert.deepEqual(await soroswapPairAddresses(), []);
  assert.deepEqual(asked, [], "kept like any list");

  pairsLib._resetForTests();
  reset();
  const both = await Promise.all([soroswapPairAddresses(), soroswapPairAddresses(), lp.warmSoroswapUniverse()]);
  assert.deepEqual(both, [PAIRS.slice(0, 3), PAIRS.slice(0, 3), PAIRS.slice(0, 3)]);
  assert.equal(count("all_pairs_length@CA4H"), 1, "callers at the same moment share it");
});

test("LP Discovery: a position in a pair that can't be listed fails visibly, then shows", async () => {
  failing.set("all_pairs@1", Infinity);
  await assert.rejects(lp.discoverSoroswapPositions(USER, { xlmPrice: { usd: 0.1 } }), /Soroswap's pair list couldn't be read/,
    "the adapter fails (the server serves its last good result or marks it degraded), not 'no positions'");
  failing.clear();
  const [pos] = await lp.discoverSoroswapPositions(USER, { xlmPrice: { usd: 0.1 } });
  assert.equal(pos.poolContractId, PAIRS[1]);
  assert.deepEqual(pos.amounts, { token0: "10000000", token1: "1000000" }, "half the pair");
});

test("the DeFi tab: a pair whose tokens can't be read fails the Soroswap refresh; the last card is kept", async (t) => {
  const warned = [];
  t.mock.method(console, "warn", (...a) => warned.push(a.join(" ")));
  const card = () => explorer.getSnapshot({ full: true }).protocols.find((p) => p.id === "soroswap");
  await explorer.refreshOnce({ only: ["soroswap"] });
  assert.equal(card().poolsTotal, 3);
  assert.equal(card().stale, false);
  const tvl = card().totalTvlUSD;

  length = 4;
  failing.set(`token_0@${PAIRS[3].slice(0, 4)}`, Infinity);
  now += HOUR + MINUTE;
  asked = [];
  await explorer.refreshOnce({ only: ["soroswap"] });
  assert.equal(card().stale, true, "marked stale, where the pair used to be left out for an hour");
  assert.ok(warned.some((w) => /soroswap refresh failed: 1 of 4 Soroswap pairs' tokens couldn't be read/.test(w)), warned.join("\n"));
  assert.equal(card().poolsTotal, 3);
  assert.equal(card().totalTvlUSD, tvl, "the last good card");
  assert.equal(count(`token_0@${PAIRS[0].slice(0, 4)}`), 0, "the other pairs' tokens are kept");

  failing.clear();
  now += 15 * MINUTE;
  asked = [];
  await explorer.refreshOnce({ only: ["soroswap"] });
  assert.equal(card().stale, false);
  assert.equal(card().poolsTotal, 4);
  assert.equal(count(`token_0@${PAIRS[3].slice(0, 4)}`), 1, "the failed read is asked again");
  assert.deepEqual(card().pools.map((p) => p.address).sort(), [...PAIRS].sort(), "and its pool is counted");
});
