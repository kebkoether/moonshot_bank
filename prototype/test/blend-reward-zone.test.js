// The DeFi tab's Blend card read only the five built-in pools, so pools
// from Blend's v2.1 deployment, such as "Fixed v2.1", weren't in Blend's
// total. Blend's backstops (v2's and v2.1's) each keep a reward zone, the
// pools that get BLND emissions; the overview now adds those, each one its
// backstop's own pool factory says it deployed.

require("./helpers");

const test = require("node:test");
const assert = require("node:assert/strict");
const { Address, StrKey, nativeToScVal, scValToNative, xdr } = require("@stellar/stellar-sdk");

// The adapter destructures these at require time, so the mocks go in first.
const rpcLib = require("../lib/soroban-rpc");
const pricing = require("../lib/pricing-engine");

const id = (n) => StrKey.encodeContract(Buffer.alloc(32, n));
const USDC = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";
const BACKSTOP_V2 = "CAQQR5SWBXKIGZKPBZDH3KM5GQ5GUTPKB7JAFCINLZBC5WXPJKRG3IM7";
const BACKSTOP_V21 = "CCS4AZ5ORM6VLLPJTJUFRNXWBMHOO3L5WHHRPL2ZMILE35ZDMQFHOQMJ";
const FACTORY_V2 = "CDSYOAVXFY7SM5S64IZPPPYB4GVGGLMQVFREPSQQEZVIWXX5R23G4QSU";
const FACTORY_V21 = "CACUXRNBUFV7BFPKUDLVJFQI6H7EHHNSJPOFJSCWJCYUUYMORM6C63AL";
const FIXED = "CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD"; // built in
const FIXED_V21 = "CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO";
const NEW_V2 = id(1); //   a v2 pool in v2's zone that isn't built in
const IMPOSTER = id(2); // in a zone, but its backstop's factory didn't deploy it

const BUILT_IN = new Set([FIXED, "CCCCIQSDILITHMM7PBSLVDT5MISSY7R26MNZXCX4H7J5JQ5FPIYOGYFS", "CAE7QVOMBLZ53CDRGK3UNRRHG5EZ5NQA7HHTFASEMYBWHG6MDFZTYHXC",
  "CBYOBT7ZCCLQCBUYYIABZLSEGDPEUWXCUXQTZYOG3YBDR7U357D5ZIRF", "CDMAVJPFXPADND3YRL4BSM3AKZWCTFMX27GLLXCML3PD62HEQS5FPVAI"]);
const NAMES = { [FIXED_V21]: "Fixed v2.1", [NEW_V2]: "Pact", [IMPOSTER]: "Fixed v2.2" };
const SUPPLY = { [FIXED_V21]: 7_000, [NEW_V2]: 300, [IMPOSTER]: 1_000_000 }; // USDC; built-in pools 100 each
const DEPLOYED = { [FACTORY_V2]: new Set([...BUILT_IN, NEW_V2]), [FACTORY_V21]: new Set([FIXED_V21]) };

let zones; //       backstop -> pool ids, or null for no entry
let factories; //   backstop -> its PoolFact, or null
let unreadable; //  a backstop whose reads fail
let isPoolCalls;
const instanceEntry = (storage) => ({ val: { contractData: { val: { instance: { storage } } } } });
const sym = (s) => nativeToScVal(s, { type: "symbol" });
test.beforeEach(() => {
  zones = { [BACKSTOP_V2]: [FIXED, NEW_V2], [BACKSTOP_V21]: [FIXED_V21, IMPOSTER, NEW_V2] };
  factories = { [BACKSTOP_V2]: FACTORY_V2, [BACKSTOP_V21]: FACTORY_V21 };
  unreadable = null;
  isPoolCalls = [];
  Blend._clearRewardZoneCache();
});

rpcLib.getContractData = async (contractId, key) => {
  if (contractId === unreadable) throw new Error("Request failed with status code 503");
  const instance = key.type === "scvLedgerKeyContractInstance";
  if (contractId in factories) {
    if (instance) return instanceEntry(factories[contractId] ? [{ key: sym("PoolFact"), val: new Address(factories[contractId]).toScVal() }] : []);
    assert.equal(scValToNative(key), "RZ");
    return zones[contractId] ? { val: { contractData: { val: xdr.ScVal.scvVec(zones[contractId].map((p) => new Address(p).toScVal())) } } } : null;
  }
  if (instance && NAMES[contractId]) return instanceEntry([{ key: sym("Name"), val: nativeToScVal(NAMES[contractId], { type: "string" }) }]);
  return null;
};
rpcLib.getTokenMetadata = async () => ({ symbol: "USDC", decimals: 7 });
pricing.priceSorobanToken = async () => ({ usd: 1, source: "test" });
rpcLib.simulateContractCall = async (contractId, method, args = []) => {
  if (method === "is_pool") {
    isPoolCalls.push([contractId, scValToNative(args[0])]);
    return nativeToScVal(DEPLOYED[contractId].has(scValToNative(args[0])));
  }
  if (method === "get_reserve_list") return nativeToScVal([USDC]);
  if (method === "get_config") return nativeToScVal({ status: 1, bstop_rate: 2_000_000, max_positions: 6 });
  if (method === "get_reserve") {
    const usdc = SUPPLY[contractId] ?? 100;
    return nativeToScVal({
      asset: scValToNative(args[0]),
      data: { b_rate: 1_000_000_000_000n, d_rate: 1_000_000_000_000n, b_supply: BigInt(usdc) * 10_000_000n, d_supply: 0n, ir_mod: 10_000_000n },
    });
  }
  throw new Error(`unexpected ${method} on ${contractId}`);
};

const Blend = require("../lib/adapters/blend");
const explorer = require("../lib/defi-explorer");
const { _fetchBlend: fetchBlend } = explorer.getSnapshot;

test("the overview adds the reward zones' pools, named, once each; built-in pools aren't doubled; a pool its factory didn't deploy is left out", async () => {
  const overview = await Blend.getPoolsOverview();
  const names = overview.map((p) => p.name);
  assert.equal(overview.length, 7, "the 5 built in, Fixed v2.1 and Pact");
  assert.deepEqual(names.slice(5), ["Pact", "Fixed v2.1"], "after the built-in pools, in zone order");
  assert.equal(overview.filter((p) => p.contractId === FIXED).length, 1);
  assert.ok(!overview.some((p) => p.contractId === IMPOSTER), "named like Blend's, but not deployed by its backstop's factory");
});

test("each zone pool is checked with its own backstop's factory, once", async () => {
  await Blend.getPoolsOverview();
  assert.deepEqual(isPoolCalls, [
    [FACTORY_V2, FIXED], [FACTORY_V2, NEW_V2],
    [FACTORY_V21, FIXED_V21], [FACTORY_V21, IMPOSTER],
  ], "NEW_V2, also in v2.1's zone, isn't asked about again");
  await Blend.getPoolsOverview();
  assert.equal(isPoolCalls.length, 4, "the next refresh asks nothing");
});

test("Blend's card counts the v2.1 pool in its total and lists it", async () => {
  const card = await fetchBlend();
  assert.equal(card.totalTvlUSD, 5 * 100 + 7_000 + 300);
  const v21 = card.pools.find((p) => p.address === FIXED_V21);
  assert.equal(v21.name, "Fixed v2.1");
  assert.equal(v21.tvlUSD, 7_000);
  assert.equal(v21.url, `https://mainnet.blend.capital/dashboard/?poolId=${FIXED_V21}`);
});

test("a backstop that can't be read fails the refresh (the tab keeps its last good Blend); an empty zone is fine", async () => {
  unreadable = BACKSTOP_V21;
  await assert.rejects(Blend.getPoolsOverview(), /503/);
  await assert.rejects(fetchBlend(), /503/);
  unreadable = null;
  factories[BACKSTOP_V21] = null;
  await assert.rejects(Blend.getPoolsOverview(), /has no pool factory/);
  factories[BACKSTOP_V21] = FACTORY_V21;
  zones = { [BACKSTOP_V2]: null, [BACKSTOP_V21]: null };
  assert.equal((await Blend.getPoolsOverview()).length, 5, "no zone entries: the built-in pools");
});

test("a pool with no name on the ledger is called Blend pool", async () => {
  zones = { [BACKSTOP_V2]: [], [BACKSTOP_V21]: [FIXED_V21] };
  delete NAMES[FIXED_V21];
  try {
    assert.deepEqual((await Blend.getPoolsOverview()).slice(5).map((p) => p.name), ["Blend pool"]);
  } finally {
    NAMES[FIXED_V21] = "Fixed v2.1";
  }
});
