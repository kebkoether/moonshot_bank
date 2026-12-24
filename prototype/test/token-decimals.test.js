// A token's decimals that couldn't be read are not taken as 7.
//
// getTokenMetadata used to answer { symbol: "???", decimals: 7 } whenever the
// RPC couldn't be asked (a 429 after the retries, a network error), as if the
// token had said so. Every caller then used it: a 9-decimal token's Soroswap
// position read 100 times its size ($16,000 as $808,000), an 18-decimal
// one 10^11 times, and LP Discovery kept the wrong answer until a restart;
// token discovery saved it with the wallet's balance; SushiSwap positions,
// LP Positions' pools, Blend's reserves and the DeFi tab's Soroswap pools all
// fell back to 7.
//
// Now a read that couldn't be made throws, and each caller fails (the server
// serves the adapter's last good result), leaves the token out of this load,
// or leaves the pool out of this refresh. Only the contract's own answer (no
// such function) falls back, as before.

require("./helpers");
process.env.RPC_RETRY_ATTEMPTS = "2";
process.env.RPC_RETRY_BASE_MS = "1";
process.env.DISCOVERY_NONZERO_CACHE_TTL_MS = "0"; // each load reads the balance again

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const S = require("@stellar/stellar-sdk");

const rpc = require("../lib/soroban-rpc");
const pricing = require("../lib/pricing-engine");
const tokenUniverse = require("../lib/token-universe");
const historyDb = require("../lib/history-db");

// ── A fake Soroban RPC: answer(contract, method, args) → ScVal, Error, or { error } ──
let answer = () => new Error("no answer set");
const asked = [];
rpc.server.simulateTransaction = async (tx) => {
  const inv = tx.operations[0].func.invokeContract;
  const contract = S.Address.fromScAddress(inv.contractAddress).toString();
  const method = Buffer.from(inv.functionName.bytes || inv.functionName).toString();
  const args = (inv.args || []).map((a) => S.scValToNative(a));
  asked.push(`${method}@${contract.slice(0, 4)}`);
  const out = answer(contract, method, args);
  if (out instanceof Error) throw out;
  if (out && out.error) return { error: out.error, latestLedger: 1 };
  return { result: { retval: out }, latestLedger: 1 };
};
const rateLimited = () => Object.assign(new Error("Request failed with status code 429"), { response: { status: 429 } });
const i128 = (n) => S.nativeToScVal(BigInt(n), { type: "i128" });
const u32 = (n) => S.nativeToScVal(n, { type: "u32" });
const addr = (c) => new S.Address(c).toScVal();

const GOLD = S.StrKey.encodeContract(Buffer.alloc(32, 9)); // a made-up 9-decimal token
const USDC = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";
const TOK18 = S.StrKey.encodeContract(Buffer.alloc(32, 18)); // a made-up 18-decimal token
const PAIR = S.StrKey.encodeContract(Buffer.alloc(32, 1)); // a made-up pair
const FACTORY = "CA4HEQTL2WPEUYKYKCDOHCDNIV4QHNJ7EL4J4NQ6VADP7SYHVRYZ7AW2";
const G8 = GOLD.slice(0, 8); // how errors name it
const user = () => S.Keypair.random().publicKey();

/** The tokens' own answers; `down` makes every read of those listed fail as the RPC would. */
function tokens(down = new Set()) {
  return (c, m) => {
    if (down.has(c)) return rateLimited();
    const meta = { [GOLD]: [9, "GOLD9"], [USDC]: [7, "USDC"], [TOK18]: [18, "deTOK"] }[c];
    if (!meta) return null;
    if (m === "decimals") return u32(meta[0]);
    if (m === "symbol" || m === "name") return S.nativeToScVal(meta[1]);
    return null;
  };
}

test("getTokenMetadata: the token's answer, or an error when it couldn't be asked", async () => {
  answer = tokens();
  assert.deepEqual(await rpc.getTokenMetadata(GOLD), { name: "GOLD9", symbol: "GOLD9", decimals: 9 });

  // Rate-limited through the retries, a network error, a busy RPC: it throws.
  answer = tokens(new Set([GOLD]));
  await assert.rejects(rpc.getTokenMetadata(GOLD), new RegExp(`Token metadata for ${G8}… couldn't be read: Request failed with status code 429`));
  answer = (c, m) => (m === "decimals" ? Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) : tokens()(c, m));
  await assert.rejects(rpc.getTokenMetadata(GOLD), /couldn't be read: read ECONNRESET/);
  answer = (c, m) => (m === "decimals" ? Object.assign(new Error("Request failed with status code 403"), { response: { status: 403 } }) : tokens()(c, m));
  await assert.rejects(rpc.getTokenMetadata(GOLD), /couldn't be read: Request failed with status code 403/, "refused by a proxy");
  answer = (c, m) => (m === "decimals" ? { error: "preflight queue full" } : tokens()(c, m));
  await assert.rejects(rpc.getTokenMetadata(GOLD), /couldn't be read: Simulation failed: preflight queue full/);

  // The contract's own answer still falls back: no such function, or nothing returned.
  answer = (c, m) => (m === "decimals" ? { error: "HostError: Error(WasmVm, MissingValue)" } : m === "name" ? null : tokens()(c, m));
  assert.deepEqual(await rpc.getTokenMetadata(GOLD), { name: "Unknown", symbol: "GOLD9", decimals: 7 });
});

test("LP Discovery: a Soroswap position isn't valued at 7 decimals, and a failed read isn't kept", async () => {
  const lp = require("../lib/adapters/lp-discovery");
  const prices = { [GOLD]: 4000, [USDC]: 1 };
  pricing.priceSorobanToken = async (id) => (prices[id] ? { usd: prices[id] } : null);
  let down = new Set([GOLD]);
  answer = (c, m, args) => {
    if (c === FACTORY && m === "all_pairs_length") return u32(1);
    if (c === FACTORY && m === "all_pairs") return addr(PAIR);
    if (c === PAIR && m === "balance") return i128(1000);
    if (c === PAIR && m === "total_supply") return i128(1000);
    if (c === PAIR && m === "get_reserves") return S.nativeToScVal([2_000_000_000n, 80_000_000_000n], { type: ["i128", "i128"] });
    if (c === PAIR && m === "token_0") return down.has(PAIR) ? rateLimited() : addr(GOLD);
    if (c === PAIR && m === "token_1") return addr(USDC);
    return tokens(down)(c, m);
  };
  const who = user();
  await assert.rejects(lp.discoverSoroswapPositions(who, {}), new RegExp(`Soroswap hydrate failed: Token metadata for ${G8}… couldn't be read`),
    "the adapter fails (the server serves its last good result) instead of $808,000");
  down = new Set();
  const [p] = await lp.discoverSoroswapPositions(who, {});
  assert.deepEqual([p.token0.symbol, p.amounts.token0, p.token1.symbol, p.amounts.token1], ["GOLD9", "2", "USDC", "8000"]);
  assert.equal(Math.round(p.valueUSD), 16000, "and the failed read wasn't kept");

  // A pair whose token_0 can't be read isn't a "?" at 7 decimals either.
  down = new Set([PAIR]);
  await assert.rejects(lp.discoverSoroswapPositions(user(), {}), /Soroswap hydrate failed: .*429/);
});

test("token discovery: an 18-decimal token isn't shown at 7, and nothing is saved from a failed read", async () => {
  pricing.enrichSorobanTokenWithPrice = async (t) => t;
  const added = [];
  tokenUniverse.getContractIds = () => [TOK18];
  tokenUniverse.get = () => null; // decimals not known ahead
  tokenUniverse.add = (id, fields) => added.push([id, fields.decimals]);
  const { discoverSorobanTokens } = require("../lib/contract-discovery");
  let down = new Set([TOK18]);
  answer = (c, m) => (c === TOK18 && m === "balance" ? i128(5n * 10n ** 18n) : tokens(down)(c, m));
  const who = user();

  assert.deepEqual(await discoverSorobanTokens(who), [], "left out of this load, not 500,000,000,000 tokens");
  assert.equal(historyDb.getDiscoveredBalance(who, TOK18).decimals, null, "no decimals saved");
  assert.deepEqual(added, [], "nor put in the token list");

  down = new Set();
  const [t] = await discoverSorobanTokens(who);
  assert.equal(t.balance, "5.000000000000000000");
  assert.equal(t.decimals, 18);
  assert.equal(t.asset.code, "deTOK");
  assert.equal(historyDb.getDiscoveredBalance(who, TOK18).decimals, 18);
  assert.deepEqual(added, [[TOK18, 18]]);
});

test("token discovery: a saved 0 is kept, and a saved \"???\" at 7 (what a failed read used to save) is asked again", async () => {
  const PTS = S.StrKey.encodeContract(Buffer.alloc(32, 7)); // a made-up 0-decimal token
  tokenUniverse.getContractIds = () => [TOK18, PTS];
  tokenUniverse.get = () => null;
  tokenUniverse.add = () => {};
  const { discoverSorobanTokens } = require("../lib/contract-discovery");
  const who = user();
  historyDb.upsertDiscoveredBalance(who, PTS, { balanceRaw: "42", decimals: 0, symbol: "PTS" });
  historyDb.upsertDiscoveredBalance(who, TOK18, { balanceRaw: String(5n * 10n ** 18n), decimals: 7, symbol: "???" });
  answer = (c, m) => {
    if (c === PTS) return m === "balance" ? i128(42) : rateLimited(); // its metadata can't be read now
    if (c === TOK18 && m === "balance") return i128(5n * 10n ** 18n);
    return tokens()(c, m);
  };
  const got = Object.fromEntries((await discoverSorobanTokens(who)).map((t) => [t.asset.code, [t.balance, t.decimals]]));
  assert.deepEqual(got, { PTS: ["42.0", 0], deTOK: ["5.000000000000000000", 18] });
  assert.equal(historyDb.getDiscoveredBalance(who, TOK18).decimals, 18, "and the saved row is put right");
});

const NFT = "CARTUL5AWDZYBSN7HUUJZSKCAKCIAKM7M54Z76G6KRYCK4XPR3OHUQZ4";
const SUSHI_FACTORY = "CD3KRKGDRVWPXVB3VXLUMQKMX6XZ6Q2H334IVZD4XXNAMKSRVQL5GLYF";
const SUSHI_POOL = "CDGSC6BA4TCAOVSFQCUEHDMOIIHYYVNYBT6YEARS4MX3ITAHUINVGQHX";

test("SushiSwap and LP Positions' pools: a token's decimals are read, or the adapter fails", async () => {
  const lpPositions = require("../lib/adapters/lp-positions");
  pricing.priceSorobanToken = async (id) => ({ [GOLD]: { usd: 4000 }, [USDC]: { usd: 1 } }[id] || null);
  let ops = [];
  global.fetch = async (url) => ({ ok: true, json: async () => ({ _embedded: { records: String(url).includes("/operations") ? ops : [] } }) });
  let down = new Set([GOLD]);
  let sushi = true;
  answer = (c, m, args) => {
    if (c === NFT && m === "get_user_positions_with_fees") {
      return S.nativeToScVal(sushi ? [{
        fee: 500, liquidity: 1000n, tick_lower: -100, tick_upper: 100, token0: new S.Address(GOLD), token1: new S.Address(USDC),
        token_id: 7, tokens_owed0: 0n, tokens_owed1: 0n,
      }] : []);
    }
    if (c === SUSHI_FACTORY && m === "get_pool") return addr(SUSHI_POOL);
    if (c === SUSHI_POOL && m === "slot0") return S.nativeToScVal({ sqrt_price_x96: 79228162514264337593543950336n, tick: 0 });
    if (c === NFT && m === "position_principal") return S.nativeToScVal([2_000_000_000n, 80_000_000_000n], { type: ["i128", "i128"] });
    if (c === PAIR && m === "get_reserves") return S.nativeToScVal([2_000_000_000n, 80_000_000_000n], { type: ["i128", "i128"] });
    if (c === PAIR && m === "get_tokens") return S.nativeToScVal([new S.Address(GOLD), new S.Address(USDC)]);
    if (c === PAIR && m === "share_id") return { error: "HostError: Error(WasmVm, MissingValue)" };
    if (c === PAIR && m === "balance") return i128(500);
    if (c === PAIR && m === "total_supply") return i128(1000);
    return tokens(down)(c, m);
  };

  // SushiSwap V3.
  const who = user();
  await assert.rejects(lpPositions.getPositions(who, {}), new RegExp(`SushiSwap V3: Token metadata for ${G8}… couldn't be read`));
  down = new Set();
  const [pos] = await lpPositions.getPositions(who, {});
  assert.deepEqual([pos.token0.decimals, pos.amounts.token0, pos.amounts.token1], [9, "2.00", "8000"]);
  assert.equal(Math.round(pos.valueUSD), 16000);

  // A pool found in the wallet's own contract calls.
  sushi = false;
  ops = [{ type: "invoke_host_function", parameters: [{ type: "Address", value: addr(PAIR).toXDR("base64") }] }];
  down = new Set([GOLD]);
  const other = user();
  await assert.rejects(lpPositions.getPositions(other, {}), new RegExp(`LP Positions: Token metadata for ${G8}… couldn't be read`),
    "the adapter fails, rather than valuing the pool at 7 decimals or leaving it out");
  down = new Set();
  const [pool] = await lpPositions.getPositions(other, {});
  assert.equal(pool.contractId, PAIR);
  assert.deepEqual([pool.token0.decimals, pool.amounts.token0, pool.amounts.token1], [9, "1.00", "4000"]);
  assert.equal(Math.round(pool.valueUSD), 8000, "half the pair: 1 GOLD9 ($4,000) + 4,000 USDC, and nothing cached from the failure");
});

test("Blend's reserves and the DeFi tab's Soroswap pools don't guess 7 either", () => {
  const blend = fs.readFileSync(path.join(__dirname, "../lib/adapters/blend.js"), "utf8");
  const resolve = blend.slice(blend.indexOf("async function _resolveAssetMetadata("), blend.indexOf("// Pending BLND"));
  assert.match(resolve, /catch \(e\) \{[\s\S]*?if \(decimals == null\) throw e;/, "no decimals and no answer: fail");
  assert.doesNotMatch(resolve, /decimals = 7/);
  const explorer = fs.readFileSync(path.join(__dirname, "../lib/defi-explorer.js"), "utf8");
  const soroswap = explorer.slice(explorer.indexOf("async function fetchSoroswap("), explorer.indexOf("async function fetchSoroswap(") + 2500);
  assert.match(soroswap, /const \[dec0, dec1, meta0, meta1\] = await Promise\.all\(\[\s*_decimals\(p\.token0\),\s*_decimals\(p\.token1\),/);
  assert.doesNotMatch(soroswap, /\?\? 7/);
});
