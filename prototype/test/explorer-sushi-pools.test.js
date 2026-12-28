// The DeFi tab's SushiSwap card looked up pools only between nine tokens
// fixed in the code. Sushi's factory can't list its pools, so pools with any
// other token were never found: on 2026-12-17 it had 38 pools, not 6, and
// the card showed $1.8M where DefiLlama showed $16.2M. Now every token
// Stellar Scope knows is looked up against XLM, USDC, EURC and PYUSD too, a
// pool once found is kept, and an empty pair is asked again after 6 hours.

require("./helpers");

const test = require("node:test");
const assert = require("node:assert/strict");
const { Address, StrKey, nativeToScVal, scValToNative, xdr } = require("@stellar/stellar-sdk");

const XLM = "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA";
const USDC = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";
const EURC = "CDTKPWPLOURQA2SGTKTUQOWRCBZEORB4BWBOMJ3D3ZTQQSGE5F6JBQLV";
const PYUSD = "CCCRWH6Q3FNP3I2I57BDLM5AFAT7O6OF6GKQOC6SSJNDAVRZ57SPHGU2";
const USDT0 = "CBSJZEIO5C7KC2SF3MKSNXXJSW5G3VTNBX4ATMKUI3B2MR4JKM4R26YF";
const DEJAAA = "CC64WBDGS6QQP22QTTIACYIXT3WF7BBQEYOQPLTP7GTKYY7PZ74QYGSL"; // 18 decimals, no price here
const NEWTOKEN = StrKey.encodeContract(Buffer.alloc(32, 9));
const POOL_XLM_USDC = StrKey.encodeContract(Buffer.alloc(32, 1));
const POOL_USDT0 = StrKey.encodeContract(Buffer.alloc(32, 2));
const POOL_DEJAAA = StrKey.encodeContract(Buffer.alloc(32, 3));
const POOL_NEW = StrKey.encodeContract(Buffer.alloc(32, 4));

const DECIMALS = { [DEJAAA]: 18 };
const PRICES = { [XLM]: 0.2, [USDC]: 1, [USDT0]: 1, [EURC]: 1.1, [PYUSD]: 1 };
const SYMBOLS = { [USDT0]: "USDT0", [DEJAAA]: "deJAAA", [NEWTOKEN]: "NEW" };

let pools; //     "a:b:fee" (sorted) -> pool
let balances; //  "token|holder" -> raw
let failing; //   "a:b:fee" lookups that fail this time
let lookups; //   every get_pool asked, as "a:b:fee"
let tokens; //    what the token list holds
const key = (a, b, fee) => `${[a, b].sort().join(":")}:${fee}`;
function reset() {
  pools = { [key(XLM, USDC, 3000)]: POOL_XLM_USDC, [key(USDT0, USDC, 500)]: POOL_USDT0, [key(DEJAAA, USDC, 500)]: POOL_DEJAAA };
  balances = {
    [`${XLM}|${POOL_XLM_USDC}`]: "50000000000", //       5,000 XLM
    [`${USDC}|${POOL_XLM_USDC}`]: "10000000000", //      1,000 USDC
    [`${USDT0}|${POOL_USDT0}`]: "47418458990990", //  4,741,845.9 USDT0
    [`${USDC}|${POOL_USDT0}`]: "3718277273791", //      371,827.7 USDC
    [`${DEJAAA}|${POOL_DEJAAA}`]: (1_773_064n * 10n ** 18n).toString(),
    [`${USDC}|${POOL_DEJAAA}`]: "21661603937268", //  2,166,160.4 USDC
    [`${NEWTOKEN}|${POOL_NEW}`]: "10000000", //              1 NEW
    [`${EURC}|${POOL_NEW}`]: "1000000000", //              100 EURC
  };
  failing = new Set();
  lookups = [];
  tokens = [USDT0, DEJAAA, USDC, "GNOTACONTRACT", null];
}

const rpc = require("../lib/soroban-rpc");
rpc.simulateContractCall = async (contract, method, args = []) => {
  if (method === "get_pool") {
    const [a, b] = args.slice(0, 2).map((v) => Address.fromScVal(v).toString());
    const k = key(a, b, Number(scValToNative(args[2])));
    lookups.push(k);
    if (failing.has(k)) throw new Error("RPC HTTP 503");
    return pools[k] ? new Address(pools[k]).toScVal() : xdr.ScVal.scvVoid();
  }
  if (method === "decimals") return nativeToScVal(DECIMALS[contract] ?? 7, { type: "u32" });
  throw new Error(`unexpected call ${method}`);
};
rpc.getTokenBalanceStrict = async (token, holder) => balances[`${token}|${holder}`] || "0";
rpc.getTokenMetadata = async (contract) => ({ name: "T", symbol: SYMBOLS[contract] || "T", decimals: DECIMALS[contract] ?? 7 });
const pricing = require("../lib/pricing-engine");
pricing.priceSorobanToken = async (contract) => (PRICES[contract] ? { usd: PRICES[contract], source: "test" } : null);
const realSetTimeout = global.setTimeout;
global.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms === 50 ? 0 : ms, ...rest);
test.after(() => { global.setTimeout = realSetTimeout; });

const explorer = require("../lib/defi-explorer");
explorer._sushiDeps.tokens = () => tokens;

let now;
test.beforeEach((t) => {
  explorer._resetForTests();
  reset();
  now = Date.UTC(2026, 11, 17, 12, 0, 0);
  t.mock.method(Date, "now", () => now);
});
const card = () => explorer.getSnapshot({ full: true }).protocols.find((p) => p.id === "sushiswap");
async function refresh(afterMs = 0) {
  now += afterMs;
  await explorer.refreshOnce({ only: ["sushiswap"] });
  return card();
}
const near = (a, b) => Math.abs(a - b) < 1e-3;
const HOUR = 60 * 60_000;
// Sushi's own 9 tokens, every pair, 4 fee tiers; and each other token against 4 quotes, 4 fee tiers.
const OWN = 36 * 4;
const PER_TOKEN = 4 * 4;

test("pools with tokens outside Sushi's own nine are found, named and valued", async () => {
  const c = await refresh();
  assert.equal(c.poolsTotal, 3);
  const byAddr = Object.fromEntries(c.pools.map((p) => [p.address, p]));
  assert.equal(byAddr[POOL_USDT0].name, "USDT0 / USDC (0.05%)");
  assert.ok(near(byAddr[POOL_USDT0].tvlUSD, 4_741_845.899099 + 371_827.7273791));
  // An 18-decimal token with no price: $0 for its side, its USDC still counts.
  assert.equal(byAddr[POOL_DEJAAA].name, "deJAAA / USDC (0.05%)");
  assert.ok(near(byAddr[POOL_DEJAAA].tvlUSD, 2_166_160.3937268));
  assert.ok(near(c.totalTvlUSD, 5_000 * 0.2 + 1_000 + 4_741_845.899099 + 371_827.7273791 + 2_166_160.3937268));
  // Sushi's nine, plus USDT0 and deJAAA against the quotes; USDC is one of the nine; non-contracts skipped.
  assert.equal(lookups.length, OWN + 2 * PER_TOKEN);
  assert.equal(new Set(lookups).size, lookups.length, "each pair once");
});

test("the next refresh asks nothing; a new token is asked about at once; empty pairs again after 6 hours", async () => {
  await refresh();
  lookups = [];
  await refresh(5 * 60_000);
  assert.equal(lookups.length, 0, "nothing new to ask");

  tokens.push(NEWTOKEN);
  pools[key(NEWTOKEN, EURC, 10000)] = POOL_NEW;
  const c = await refresh(5 * 60_000);
  assert.equal(lookups.length, PER_TOKEN, "only the new token's");
  assert.ok(c.pools.some((p) => p.address === POOL_NEW && p.name === "NEW / EURC (1%)"));

  lookups = [];
  await refresh(6 * HOUR);
  const found = 4; // pools aren't asked about again
  assert.equal(lookups.length, OWN + 3 * PER_TOKEN - found);
  for (const k of [key(XLM, USDC, 3000), key(USDT0, USDC, 500), key(DEJAAA, USDC, 500), key(NEWTOKEN, EURC, 10000)]) {
    assert.ok(!lookups.includes(k), `${k} found before, not asked again`);
  }
});

test("a lookup that fails fails the refresh; the next one asks only what's left", async () => {
  failing.add(key(USDT0, USDC, 500));
  failing.add(key(XLM, PYUSD, 100));
  const c = await refresh();
  assert.equal(c.totalTvlUSD, null, "no total without the USDT0 pool, rather than a smaller one");
  assert.match(c.error, /2 of \d+ SushiSwap pool lookups failed/);

  failing.clear();
  lookups = [];
  const ok = await refresh(5 * 60_000);
  assert.deepEqual(lookups.sort(), [key(USDT0, USDC, 500), key(XLM, PYUSD, 100)].sort());
  assert.equal(ok.poolsTotal, 3);
  assert.equal(ok.stale, false);
});

test("at most 200 other tokens are looked up", async () => {
  tokens = Array.from({ length: 250 }, (_, i) => StrKey.encodeContract(Buffer.alloc(32, (i % 250) + 1).fill(i >> 8, 0, 1)));
  await refresh();
  assert.equal(lookups.length, OWN + 200 * PER_TOKEN);
});
