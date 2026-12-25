// The DeFi tab's SushiSwap and Sentora TVL: a read that fails fails the
// refresh, and the last good TVL stays.
//
// Both read balances with getTokenBalance, which answers "0" when the RPC
// can't be asked, and decimals with getTokenMetadata, which answers 7. So an
// RPC hiccup showed a Sentora vault at $0 and a SushiSwap pool with a side
// missing, or an 8-decimal SolvBTC side at ten times its size, until the
// next refresh. SushiSwap's pool discovery took a failed read for "no pool"
// and kept that list for an hour.
//
// The RPC is faked here. The lenient helpers are faked as they behave (a
// failure reads as "0" / 7 decimals), so the same tests run against main.

require("./helpers");

const test = require("node:test");
const assert = require("node:assert/strict");
const { Address, StrKey, nativeToScVal, scValToNative, xdr } = require("@stellar/stellar-sdk");

// ── A fake RPC ───────────────────────────────────────────────────────────────

const XLM = "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA";
const USDC = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";
const SOLVBTC = "CBIJBDNZNF4X35BJ4FFZWCDBSCKOP5NB4PLG4SNENRMLAPYG4P5FM6VN";
const PYUSD = "CCCRWH6Q3FNP3I2I57BDLM5AFAT7O6OF6GKQOC6SSJNDAVRZ57SPHGU2";
const POOL_XLM_SOLV = "CCR2CH4GQVCZHG7CHFVMNANCK45CU5DVKXZIIITDZQAU3CEJZ7RQH2MQ";
const POOL_XLM_USDC = StrKey.encodeContract(Buffer.alloc(32, 7));
const SENTORA_XLM = "CA54LVHMAY7HGLMVPN4W72XJB4OGKVZBZX26FWN6JD4P3HJFWQUQEHJO";
const SENTORA_USDC = "CAHEWHOPPDBQYFMAOLDOXXGUX2BCR7EXP4CWYCRY3NEAJB35YPZMMJFF";
const SENTORA_PYUSD = "CAQRAXBU6G4AAX4BZ7R4WLB62TSVAQFS5ZXJDVXRLAU2NZ2ZTGU5QOYB";

const DECIMALS = { [XLM]: 7, [USDC]: 7, [SOLVBTC]: 8, [PYUSD]: 7 };
const PRICES = { [XLM]: 0.2, [USDC]: 1, [SOLVBTC]: 100_000, [PYUSD]: 1 };

let pools; // "tokenA|tokenB|fee" -> pool address
let balances; // "token|holder" -> raw amount
let failing; // keys of reads that fail this time: "balance|token|holder", "decimals|token", "get_pool|tokenA|tokenB|fee"

const rpcDown = () => new Error("RPC HTTP 503");

function reset() {
  pools = {
    [`${XLM}|${SOLVBTC}|3000`]: POOL_XLM_SOLV,
    [`${XLM}|${USDC}|500`]: POOL_XLM_USDC,
  };
  balances = {
    [`${XLM}|${POOL_XLM_SOLV}`]: "10000000000", // 1,000 XLM
    [`${SOLVBTC}|${POOL_XLM_SOLV}`]: "100000000", // 1 SolvBTC (8 decimals)
    [`${XLM}|${POOL_XLM_USDC}`]: "50000000000", // 5,000 XLM
    [`${USDC}|${POOL_XLM_USDC}`]: "10000000000", // 1,000 USDC
    [`${XLM}|${SENTORA_XLM}`]: "100000000000", // 10,000 XLM
    [`${USDC}|${SENTORA_USDC}`]: "200000000000", // 20,000 USDC
    [`${PYUSD}|${SENTORA_PYUSD}`]: "30000000000", // 3,000 PYUSD
  };
  failing = new Set();
}

async function balanceStrict(token, holder) {
  if (failing.has(`balance|${token}|${holder}`)) throw rpcDown();
  return balances[`${token}|${holder}`] || "0";
}

const rpc = require("../lib/soroban-rpc");
rpc.simulateContractCall = async (contract, method, args = []) => {
  if (method === "get_pool") {
    const [a, b] = args.slice(0, 2).map((v) => Address.fromScVal(v).toString());
    const fee = Number(scValToNative(args[2]));
    if (failing.has(`get_pool|${a}|${b}|${fee}`)) throw rpcDown();
    const pool = pools[`${a}|${b}|${fee}`];
    return pool ? new Address(pool).toScVal() : xdr.ScVal.scvVoid();
  }
  if (method === "decimals") {
    if (failing.has(`decimals|${contract}`)) throw rpcDown();
    return nativeToScVal(DECIMALS[contract] ?? 7, { type: "u32" });
  }
  throw new Error(`unexpected call ${method}`);
};
rpc.getTokenBalanceStrict = balanceStrict;
// As they behave: a failure reads as "0", and as 7 decimals.
rpc.getTokenBalance = async (token, holder) => balanceStrict(token, holder).catch(() => "0");
rpc.getTokenMetadata = async (contract) => ({
  name: "T", symbol: "T",
  decimals: failing.has(`decimals|${contract}`) ? 7 : (DECIMALS[contract] ?? 7),
});

const pricing = require("../lib/pricing-engine");
pricing.priceSorobanToken = async (contract) => (PRICES[contract] ? { usd: PRICES[contract], source: "test" } : null);

// Discovery pauses 50 ms between its reads; not in a test.
const realSetTimeout = global.setTimeout;
global.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms === 50 ? 0 : ms, ...rest);
test.after(() => { global.setTimeout = realSetTimeout; });

const explorer = require("../lib/defi-explorer");
// Only Sushi's own tokens here (test/explorer-sushi-pools.test.js has the rest).
if (explorer._sushiDeps) explorer._sushiDeps.tokens = () => []; // (absent on main)

// ── Helpers ──────────────────────────────────────────────────────────────────

let now;
test.beforeEach((t) => {
  explorer._resetForTests();
  reset();
  now = Date.UTC(2026, 10, 13, 12, 0, 0);
  t.mock.method(Date, "now", () => now);
});

const card = (id) => explorer.getSnapshot({ full: true }).protocols.find((p) => p.id === id);
async function refresh(id, afterMs = 0) {
  now += afterMs;
  await explorer.refreshOnce({ only: [id] });
  return card(id);
}
const FIVE_MIN = 5 * 60_000;
const near = (a, b) => Math.abs(a - b) < 1e-6;

const SUSHI_TVL = (1000 * 0.2 + 1 * 100_000) + (5000 * 0.2 + 1000 * 1); // 102,200
const SENTORA_TVL = 10_000 * 0.2 + 20_000 + 3_000; // 25,000

// ── SushiSwap ────────────────────────────────────────────────────────────────

test("SushiSwap: each side of a pool at its token's decimals", async () => {
  const c = await refresh("sushiswap");
  assert.ok(near(c.totalTvlUSD, SUSHI_TVL), `total ${c.totalTvlUSD}`);
  const solv = c.pools.find((p) => p.address === POOL_XLM_SOLV);
  assert.ok(near(solv.tvlUSD, 100_200), `XLM/SolvBTC ${solv.tvlUSD}`);
  assert.equal(c.stale, false);
});

test("SushiSwap: a balance read that fails keeps the last good TVL, marked stale", async () => {
  await refresh("sushiswap");
  failing.add(`balance|${SOLVBTC}|${POOL_XLM_SOLV}`);
  const c = await refresh("sushiswap", FIVE_MIN);
  assert.ok(near(c.totalTvlUSD, SUSHI_TVL), `total ${c.totalTvlUSD}, not without SolvBTC's $100,000`);
  assert.equal(c.stale, true);
  assert.match(explorer.getSnapshot({ full: true }).protocols.find((p) => p.id === "sushiswap").lastUpdated, /T12:00:00/);

  failing.clear();
  const back = await refresh("sushiswap", FIVE_MIN);
  assert.equal(back.stale, false, "the next good read clears it");

  // The pool's other side too.
  failing.add(`balance|${XLM}|${POOL_XLM_USDC}`);
  const again = await refresh("sushiswap", FIVE_MIN);
  assert.ok(near(again.totalTvlUSD, SUSHI_TVL), `total ${again.totalTvlUSD}, not without 5,000 XLM`);
  assert.equal(again.stale, true);
});

test("SushiSwap: a decimals read that fails isn't taken as 7", async () => {
  // 7 decimals would make the 1 SolvBTC ten: $1,000,000 instead of $100,000.
  failing.add(`decimals|${SOLVBTC}`);
  const c = await refresh("sushiswap");
  assert.equal(c.totalTvlUSD, null, "no TVL yet, rather than a wrong one");
  assert.match(c.error, /couldn't be read/);

  failing.clear();
  const ok = await refresh("sushiswap", FIVE_MIN);
  assert.ok(near(ok.totalTvlUSD, SUSHI_TVL));
});

test("SushiSwap: a discovery read that fails isn't taken for 'no pool'", async () => {
  failing.add(`get_pool|${XLM}|${SOLVBTC}|3000`);
  const c = await refresh("sushiswap");
  assert.equal(c.totalTvlUSD, null, "not $2,000 without the XLM/SolvBTC pool");

  failing.clear();
  const ok = await refresh("sushiswap", FIVE_MIN);
  assert.ok(near(ok.totalTvlUSD, SUSHI_TVL), "the next refresh finds every pool");
  assert.equal(ok.poolsTotal, 2);
});

test("SushiSwap: a pool that holds nothing is still $0", async () => {
  balances[`${XLM}|${POOL_XLM_USDC}`] = "0";
  balances[`${USDC}|${POOL_XLM_USDC}`] = "0";
  const c = await refresh("sushiswap");
  assert.ok(near(c.totalTvlUSD, 100_200));
  assert.equal(c.stale, false);
});

// ── Sentora ──────────────────────────────────────────────────────────────────

test("Sentora: every vault at its balance", async () => {
  const c = await refresh("sentora");
  assert.ok(near(c.totalTvlUSD, SENTORA_TVL), `total ${c.totalTvlUSD}`);
  assert.equal(c.pools.length, 3);
});

test("Sentora: a balance read that fails keeps the last good TVL, not a $0 vault", async () => {
  await refresh("sentora");
  failing.add(`balance|${USDC}|${SENTORA_USDC}`);
  const c = await refresh("sentora", FIVE_MIN);
  assert.ok(near(c.totalTvlUSD, SENTORA_TVL), `total ${c.totalTvlUSD}`);
  assert.ok(near(c.pools.find((p) => p.address === SENTORA_USDC).tvlUSD, 20_000));
  assert.equal(c.stale, true);
});

test("Sentora: a decimals read that fails isn't taken as 7", async () => {
  DECIMALS[PYUSD] = 6;
  balances[`${PYUSD}|${SENTORA_PYUSD}`] = "3000000000"; // 3,000 PYUSD at 6 decimals
  try {
    failing.add(`decimals|${PYUSD}`);
    const c = await refresh("sentora");
    assert.equal(c.totalTvlUSD, null, "not $300 for 3,000 PYUSD");
    failing.clear();
    const ok = await refresh("sentora", FIVE_MIN);
    assert.ok(near(ok.totalTvlUSD, SENTORA_TVL));
  } finally {
    DECIMALS[PYUSD] = 7;
  }
});
