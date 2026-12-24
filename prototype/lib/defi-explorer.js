/**
 * DeFi Explorer — protocol & pool directory for the top-level "DeFi" tab.
 *
 * Answers "what DeFi exists on Stellar, how big is it, and what does it pay?"
 * for a newcomer. This is a DIRECTORY (protocol → pools ≥ TVL threshold),
 * not a portfolio tracker — no user addresses involved.
 *
 * Architecture mirrors rwa-yield-fetcher.js (the proven pattern in this repo):
 *   - One fetcher per protocol. Each returns a full protocol entry
 *     { ...meta, pools: [...] } or null on failure — never throws past
 *     its boundary.
 *   - Background refresh loop keeps a cache warm; the HTTP endpoint serves
 *     the cache instantly and never triggers network calls on the request
 *     path. Stale-grace: a failed refresh keeps the previous value up to
 *     24h so transient API outages don't blank the page.
 *   - Per-protocol refresh intervals reflect data-source cost:
 *       Aquarius            (one HTTP call)      → every cycle (60s min gap)
 *       Upshift             (one 13 MB call; Upshift updates daily) → 1h,
 *                           5 min after a failure
 *       Blend               (~30 RPC calls)      → 5 min
 *       Sentora             (1 RPC call)         → 5 min
 *       SushiSwap           (pools found once; data 5 min)
 *       Soroswap            (universe 1h, TVL 15 min — 214 pairs is heavy)
 *       Templar             (static card, refreshed daily for custody TVL)
 *
 * Data-source notes (validated live 2026-08-07, see PR description):
 *   - Aquarius API returns USD values in 7-DECIMAL FIXED POINT — divide by 1e7.
 *   - Sushi/Soroswap publish no APY on-chain (fee APR needs volume history
 *     behind gated APIs) → pools carry apy: null, UI renders "—".
 *   - Upshift API `tvl` field is USD (verified: on-chain vault buffer ≈ 5% of
 *     tvl, matching their reserve_target of 0.05).
 *   - Templar's lending logic lives on NEAR; Stellar custody ≈ $65K (below
 *     threshold) → card only, no pool rows.
 */

const { simulateContractCall, getTokenBalanceStrict, getTokenMetadata } = require("./soroban-rpc");
const pricingEngine = require("./pricing-engine");
const BlendAdapter = require("./adapters/blend");
const UpshiftAdapter = require("./adapters/upshift");
const StellarSdk = require("@stellar/stellar-sdk");
const { untilAborted } = require("./until-aborted");
const { upshiftApy } = require("./upshift-apy");
const tokenUniverse = require("./token-universe");
const { Address, nativeToScVal, scValToNative } = StellarSdk;

// ── Config ──────────────────────────────────────────────────────────────────

const MIN_POOL_TVL_USD = Number(process.env.DEFI_EXPLORER_MIN_TVL_USD || 250_000);
const REFRESH_INTERVAL = 60_000;            // main loop tick
const STALE_GRACE = 24 * 60 * 60_000;       // serve stale values up to 24h on failure

const XLM_SAC = "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA";
const USDC_SAC = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";
const PYUSD_SAC = "CCCRWH6Q3FNP3I2I57BDLM5AFAT7O6OF6GKQOC6SSJNDAVRZ57SPHGU2";

// ── Protocol metadata (hand-written blurbs; pool notes are auto-generated) ──

const PROTOCOL_META = {
  blend: {
    id: "blend",
    name: "Blend",
    category: "Lending",
    url: "https://mainnet.blend.capital",
    blurb:
      "Stellar's main lending protocol. Supply assets to earn interest, or borrow against " +
      "your collateral. Each pool is isolated — problems in one pool can't spread to " +
      "others — and a shared \"backstop\" insurance layer absorbs bad debt first.",
  },
  aquarius: {
    id: "aquarius",
    name: "Aquarius",
    category: "AMM / DEX",
    url: "https://aqua.network",
    blurb:
      "Stellar's largest automated market maker (AMM). Deposit two tokens into a pool " +
      "and earn a share of every swap fee, plus AQUA token rewards on incentivized " +
      "pools. Pools come in three flavors: standard, stable (for pegged pairs), and " +
      "concentrated (higher capital efficiency, more active management).",
  },
  soroswap: {
    id: "soroswap",
    name: "Soroswap",
    category: "AMM / DEX",
    url: "https://soroswap.finance",
    blurb:
      "The first AMM built on Soroban, Stellar's smart contract platform. Classic " +
      "constant-product pools (like Uniswap V2): deposit a 50/50 pair, earn swap fees. " +
      "Also aggregates routes across other Stellar DEXes for best-price swaps.",
  },
  sushiswap: {
    id: "sushiswap",
    name: "SushiSwap V3",
    category: "AMM / DEX",
    url: "https://www.sushi.com/stellar/explore/pools",
    blurb:
      "The multichain DEX veteran, live on Stellar since early 2026 with V3 " +
      "concentrated liquidity: liquidity providers choose a price range for their " +
      "capital, earning more fees when trades happen inside it. More efficient than " +
      "classic pools, but needs more active management.",
  },
  upshift: {
    id: "upshift",
    name: "Upshift",
    category: "Yield Vaults",
    url: "https://app.upshift.finance",
    blurb:
      "Tokenized yield vaults. Deposit a single asset (USDC or XLM) and receive a " +
      "vault share token that grows in value as the vault's strategy earns yield. " +
      "The Gami vaults on Stellar route deposits to institutional strategies — " +
      "no pair management or lending decisions needed.",
  },
  sentora: {
    id: "sentora",
    name: "Sentora",
    category: "Yield Vaults",
    url: "https://stellardefihub.com/vaults",
    blurb:
      "Institutional DeFi infrastructure (part of the Stellar DeFi Hub initiative). " +
      "Three vaults take XLM, USDC or PYUSD deposits under a principal-escrow design, " +
      "each paying a reward rate published by Sentora for a fixed-term campaign, " +
      "claimable when the campaign ends.",
  },
  templar: {
    id: "templar",
    name: "Templar",
    category: "Lending",
    url: "https://templarfi.org",
    blurb:
      "Cross-chain lending settled on NEAR: deposit USDC to earn yield, or borrow against collateral including Stellar assets (XLM, CETES, USTRY, deJAAA) bridged via HOT Omni. Rates float per market.",
  },
  k2: {
    id: "k2",
    name: "K2 Lend",
    category: "Lending",
    url: "https://app.k2lend.com",
    blurb:
      "Aave-V3-style lending on Soroban by Kinetic: supply USDC, XLM, PYUSD, or SolvBTC to earn interest, or borrow against your deposits. Isolated risk per reserve with RedStone oracles.",
  },
  etherfuse: {
    id: "etherfuse",
    name: "Etherfuse Stablebonds",
    category: "RWA Yield",
    url: "https://etherfuse.com",
    thresholdExempt: true,
    blurb:
      "Tokenized sovereign bonds (CETES, USTRY, EUROB, TESOURO, KTB) that accrue yield while you hold them. Below: every venue on Stellar where the bonds earn or trade — lending markets and AMM pools included regardless of size.",
  },
};

// ── Shared helpers ──────────────────────────────────────────────────────────

function _sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function _parallelMap(items, worker, concurrency = 5) {
  const out = new Array(items.length);
  let i = 0;
  async function pump() {
    while (i < items.length) {
      const idx = i++;
      try {
        out[idx] = await worker(items[idx], idx);
      } catch (e) {
        if (/429|rate/i.test(e?.message || "")) {
          await _sleep(300 + Math.random() * 400);
          try { out[idx] = await worker(items[idx], idx); }
          catch { out[idx] = null; }
        } else { out[idx] = null; }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, pump));
  return out;
}

async function _priceToken(contractId) {
  try {
    const p = await pricingEngine.priceSorobanToken(contractId);
    return p && Number.isFinite(p.usd) ? p.usd : null;
  } catch { return null; }
}

// A token's decimals, read once (they never change). A read that fails
// throws, and so does a token with no decimals: getTokenMetadata would
// answer 7 for that, which put an 8-decimal SolvBTC side of a SushiSwap
// pool at ten times its size.
const _decimalsCache = new Map();
async function _decimals(contractId) {
  if (_decimalsCache.has(contractId)) return _decimalsCache.get(contractId);
  const raw = await simulateContractCall(contractId, "decimals");
  const d = raw == null ? NaN : Number(scValToNative(raw));
  if (!Number.isInteger(d) || d < 0 || d > 38) throw new Error(`no decimals for ${contractId.slice(0, 8)}`);
  _decimalsCache.set(contractId, d);
  return d;
}

async function _tokenSymbol(contractId) {
  try {
    if (contractId === XLM_SAC) return "XLM";
    const meta = await getTokenMetadata(contractId);
    return meta?.symbol || contractId.slice(0, 6) + "…";
  } catch { return contractId.slice(0, 6) + "…"; }
}

// Parse Aquarius "tokens_str" entries: "native" or "CODE:ISSUER".
function _aquaTokenCode(s) {
  if (!s || s === "native") return "XLM";
  return String(s).split(":")[0];
}

// ── Aquarius ────────────────────────────────────────────────────────────────

const AQUA_SCALE = 1e7; // ALL USD values in the Aquarius API are 7-dec fixed point

const AQUARIUS_PAGE_TIMEOUT_MS = 20_000;

async function fetchAquarius() {
  const pools = [];
  let total = Infinity;
  let page = 1;
  let totalTvl = 0;
  let allCount = 0;

  while (pools.length + 0 < total && page <= 6) {
    // Each page has a time limit, and so does its body read (see fetchUpshift).
    const signal = AbortSignal.timeout(AQUARIUS_PAGE_TIMEOUT_MS);
    const res = await fetch(`https://amm-api.aqua.network/pools/?page=${page}&size=100`, {
      headers: { "User-Agent": "StellarScope/1.0" },
      signal,
    });
    if (!res.ok) throw new Error(`Aquarius HTTP ${res.status}`);
    const data = await untilAborted(res.json(), signal);
    total = data.total ?? 0;
    allCount = total;
    for (const p of data.items || []) {
      const tvl = Number(p.liquidity_usd || 0) / AQUA_SCALE;
      totalTvl += tvl;
        const codes = (p.tokens_str || []).map(_aquaTokenCode);
      const baseApy = Number(p.apy || 0);
      const rewardsApy = Number(p.rewards_apy || 0) + Number(p.incentive_apy || 0);
      const typeLabel = p.pool_type === "stable" ? "stable"
        : p.pool_type === "concentrated" ? "concentrated" : "standard";
      pools.push({
        assets: codes,
        name: codes.join(" / "),
        tvlUSD: tvl,
        apy: baseApy,                 // fraction (0.05 = 5%)
        rewardApy: rewardsApy || 0,   // fraction
        feePct: Number(p.fee || 0) * 100,
        poolType: typeLabel,
        address: p.address,
        url: `https://aqua.network/pools/${p.address}`,
        note: `${typeLabel === "stable" ? "Stable-pair" : typeLabel === "concentrated" ? "Concentrated-liquidity" : "Standard"} pool — ` +
          `provide ${codes.join(" + ")}, earn ${ (Number(p.fee || 0) * 100).toFixed(2) }% of each swap` +
          (rewardsApy > 0 ? " plus AQUA rewards." : "."),
      });
    }
    if ((data.items || []).length < 100) break;
    page += 1;
  }

  pools.sort((a, b) => b.tvlUSD - a.tvlUSD);
  return {
    ...PROTOCOL_META.aquarius,
    totalTvlUSD: totalTvl,
    poolsShown: pools.length,
    poolsTotal: allCount,
    hasApyData: true,
    pools,
  };
}

// ── Blend (delegates to the adapter's pool-overview export) ─────────────────

// What a pool's status means for a newcomer (Blend docs, Pool Management):
// On Ice (2, 3) stops new borrowing; Frozen (4, 5) stops deposits too;
// withdrawals and repayments keep working in both. Setup (6) isn't open yet.
function blendStatusNote(status, assets) {
  if (status === 2 || status === 3) {
    return `On Ice: you can still supply ${assets.join(", ")} and earn interest; new borrowing is paused.`;
  }
  if (status === 4 || status === 5) {
    return "Frozen: no new deposits or borrowing. Existing positions can still be repaid and withdrawn.";
  }
  if (status === 6) return "Being set up: not open for deposits or borrowing yet.";
  return null;
}

async function fetchBlend() {
  const overview = await BlendAdapter.getPoolsOverview();
  // overview: [{ name, contractId, status, statusLabel, reserves: [{symbol, suppliedUSD, borrowedUSD, supplyApy, borrowApy, utilization}] }]
  // Every pool's deposits count in the total, whatever its status: the money is
  // in it. A pool that takes no deposits (Frozen, Setup) is `closed`: listed on
  // Blend's own page, kept out of the summary and its "Top APY".
  const pools = [];
  let totalTvl = 0;
  for (const p of overview) {
    const suppliedUSD = p.reserves.reduce((s, r) => s + (r.suppliedUSD || 0), 0);
    totalTvl += suppliedUSD;
    const assets = p.reserves.map((r) => r.symbol);
    const statusNote = blendStatusNote(p.status, assets);
    pools.push({
      assets,
      name: p.name,
      tvlUSD: suppliedUSD,
      // A lending pool has per-reserve APYs, not one number; surface the range.
      apy: null,
      rewardApy: 0,
      reserves: p.reserves.map((r) => ({
        symbol: r.symbol,
        suppliedUSD: r.suppliedUSD,
        borrowedUSD: r.borrowedUSD,
        supplyApy: r.supplyApy,
        borrowApy: r.borrowApy,
        utilization: r.utilization,
      })),
      address: p.contractId,
      url: `https://mainnet.blend.capital/dashboard/?poolId=${p.contractId}`,
      status: p.status,
      statusLabel: p.statusLabel || null,
      closed: p.status != null && p.status > 3,
      note: statusNote || `Lending market with ${assets.join(", ")} — supply any of these to earn ` +
        `interest, or borrow against your deposits. Rates float with utilization.`,
    });
  }
  pools.sort((a, b) => b.tvlUSD - a.tvlUSD);
  return {
    ...PROTOCOL_META.blend,
    totalTvlUSD: totalTvl,
    poolsShown: pools.length,
    poolsTotal: overview.length,
    hasApyData: true,
    apyStyle: "perReserve",
    pools,
  };
}

// ── SushiSwap V3 ────────────────────────────────────────────────────────────

const SUSHI_FACTORY = "CD3KRKGDRVWPXVB3VXLUMQKMX6XZ6Q2H334IVZD4XXNAMKSRVQL5GLYF";
// Token set from Sushi's own frontend bundle: every pair of these is looked
// up. The factory has no list of its pools; it answers get_pool for a pair
// and a fee tier.
const SUSHI_TOKENS = {
  XLM: XLM_SAC,
  USDC: "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75",
  EURC: "CDTKPWPLOURQA2SGTKTUQOWRCBZEORB4BWBOMJ3D3ZTQQSGE5F6JBQLV",
  CETES: "CAL6ER2TI6CTRAY6BFXWNWA7WTYXUXTQCHUBCIBU5O6KM3HJFG6Z6VXV",
  USDY: "CB3YA656OYIHU57657I5KGSBRHE5I3OZU4VFC22PYAOANFZHEWNYGAGP",
  USTRY: "CBLV4ATSIWU67CFSQU2NVRKINQIKUZ2ODSZBUJTJ43VJVRSBTZYOPNUR",
  SolvBTC: "CBIJBDNZNF4X35BJ4FFZWCDBSCKOP5NB4PLG4SNENRMLAPYG4P5FM6VN",
  xSolvBTC: "CAUP7NFABXE5TJRL3FKTPMWRLC7IAXYDCTHQRFSCLR5TMGKHOOQO772J",
  PYUSD: "CCCRWH6Q3FNP3I2I57BDLM5AFAT7O6OF6GKQOC6SSJNDAVRZ57SPHGU2",
};
// Every other token Stellar Scope knows (lib/token-universe.js) is looked up
// against these. Only the nine above were before: on 2026-12-17 the factory
// had 38 pools, not 6, and the others (USDT0, deJTRSY, deJAAA, XAUM, USDe…)
// held about $10M the card left out. Every pool found paired one of these.
const SUSHI_QUOTES = ["XLM", "USDC", "EURC", "PYUSD"];
const SUSHI_FEE_TIERS = [100, 500, 3000, 10000];
// A lookup that found no pool is asked again after this long: pools only get
// added. A pool once found is kept.
const SUSHI_NO_POOL_TTL = 6 * 60 * 60_000;
// Tokens looked up against the quotes, at most (the token list had 69).
const SUSHI_MAX_TOKENS = 200;
const SUSHI_SYMBOLS = Object.fromEntries(Object.entries(SUSHI_TOKENS).map(([sym, id]) => [id, sym]));

// "tokenA:tokenB:fee" (tokens sorted) -> { tokens, fee, address }, once found
const _sushiPools = new Map();
// "tokenA:tokenB:fee" -> when the factory last said it has no pool
const _sushiNoPool = new Map();
// The tokens to look up against the quotes; tests replace this.
const _sushiDeps = { tokens: () => tokenUniverse.getContractIds() };

/** Every lookup to make: [key, { tokens, fee }], each pair once. */
function _sushiLookups() {
  const out = new Map();
  const add = (a, b, fee) => {
    if (a === b) return;
    const key = `${[a, b].sort().join(":")}:${fee}`;
    if (!out.has(key)) out.set(key, { tokens: [a, b], fee });
  };
  const names = Object.keys(SUSHI_TOKENS);
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      for (const fee of SUSHI_FEE_TIERS) add(SUSHI_TOKENS[names[i]], SUSHI_TOKENS[names[j]], fee);
    }
  }
  const others = [...new Set(_sushiDeps.tokens())]
    .filter((id) => typeof id === "string" && id.startsWith("C") && !SUSHI_SYMBOLS[id])
    .slice(0, SUSHI_MAX_TOKENS);
  for (const id of others) {
    for (const q of SUSHI_QUOTES) {
      for (const fee of SUSHI_FEE_TIERS) add(id, SUSHI_TOKENS[q], fee);
    }
  }
  return out;
}

/**
 * The factory's pools, as [{ tokens, fee, address }]. Asks only what it
 * hasn't been told: the first refresh makes about 1,300 lookups, later ones
 * only new tokens' and, every 6 hours, the empty pairs' again. A lookup that
 * fails isn't taken for "no pool" (that left a pool out of the TVL for an
 * hour): the refresh fails, the last good TVL stays, and the next refresh
 * asks only what's left.
 */
async function _sushiPoolUniverse() {
  const now = Date.now();
  const todo = [..._sushiLookups()].filter(([key]) =>
    !_sushiPools.has(key) && !(now - (_sushiNoPool.get(key) ?? -Infinity) < SUSHI_NO_POOL_TTL));
  let failed = 0;
  // Two at a time, pausing between reads: keep the RPC happy.
  await _parallelMap(todo, async ([key, lookup]) => {
    try {
      const raw = await simulateContractCall(SUSHI_FACTORY, "get_pool", [
        new Address(lookup.tokens[0]).toScVal(),
        new Address(lookup.tokens[1]).toScVal(),
        nativeToScVal(lookup.fee, { type: "u32" }),
      ]);
      const addr = raw == null ? null : scValToNative(raw);
      if (addr && String(addr).startsWith("C")) _sushiPools.set(key, { ...lookup, address: String(addr) });
      else _sushiNoPool.set(key, now);
    } catch (e) {
      failed++;
    }
    await _sleep(50);
  }, 2);
  if (failed > 0) throw new Error(`${failed} of ${todo.length} SushiSwap pool lookups failed; asked again next refresh`);
  return [..._sushiPools.values()];
}

/** "USDC", "USDT0": Sushi's own name, else the token list's, else the contract's. */
async function _sushiSymbol(id) {
  return SUSHI_SYMBOLS[id] || tokenUniverse.get(id)?.symbol || _tokenSymbol(id);
}

async function fetchSushi() {
  const universe = await _sushiPoolUniverse();
  const pools = [];
  let totalTvl = 0;

  // Every read is strict: a balance or decimals read that fails throws
  // (getTokenBalance answered "0" when it couldn't ask), and a pool that
  // couldn't be read fails the whole refresh below. The last good TVL is
  // then served, marked stale, rather than a total with a side or a pool
  // missing.
  const rows = await _parallelMap(universe, async (u) => {
    const [tokenA, tokenB] = u.tokens;
    const [symA, symB] = await Promise.all([_sushiSymbol(tokenA), _sushiSymbol(tokenB)]);
    const [balARaw, balBRaw] = await Promise.all([
      getTokenBalanceStrict(tokenA, u.address),
      getTokenBalanceStrict(tokenB, u.address),
    ]);
    // A token with no price counts as $0, its pool's other side still counts.
    const [priceA, priceB] = await Promise.all([
      _priceToken(tokenA),
      _priceToken(tokenB),
    ]);
    // Most are 7-decimal SACs; Solv has 8, Centrifuge's deRWA tokens 18.
    const [decA, decB] = await Promise.all([
      _decimals(tokenA),
      _decimals(tokenB),
    ]);
    const amtA = Number(balARaw) / 10 ** decA;
    const amtB = Number(balBRaw) / 10 ** decB;
    const tvl = (priceA ? amtA * priceA : 0) + (priceB ? amtB * priceB : 0);
    return { ...u, symA, symB, tvl };
  });
  const unread = rows.filter((r) => !r).length;
  if (unread > 0) throw new Error(`${unread} of ${rows.length} SushiSwap pools couldn't be read`);

  for (const r of rows) {
    totalTvl += r.tvl;
    const feePct = r.fee / 10000;
    pools.push({
      assets: [r.symA, r.symB],
      name: `${r.symA} / ${r.symB} (${feePct}%)`,
      tvlUSD: r.tvl,
      apy: null, // fee APR needs volume history — not available on-chain
      rewardApy: 0,
      feePct,
      address: r.address,
      url: "https://www.sushi.com/stellar/explore/pools",
      note: `Concentrated-liquidity pool — provide ${r.symA} + ${r.symB} in a price ` +
        `range you choose; earn ${feePct}% of swaps that execute in range.`,
    });
  }
  pools.sort((a, b) => b.tvlUSD - a.tvlUSD);
  return {
    ...PROTOCOL_META.sushiswap,
    totalTvlUSD: totalTvl,
    poolsShown: pools.length,
    poolsTotal: universe.length,
    hasApyData: false,
    apyNote: "Fee APY requires trade-volume data SushiSwap doesn't publish on-chain.",
    pools,
  };
}

// ── Soroswap ────────────────────────────────────────────────────────────────

const SOROSWAP_FACTORY = "CA4HEQTL2WPEUYKYKCDOHCDNIV4QHNJ7EL4J4NQ6VADP7SYHVRYZ7AW2";
const SOROSWAP_UNIVERSE_TTL = 60 * 60_000;

let _soroswapUniverse = { pairs: [], ts: 0 };

async function _soroswapPairUniverse() {
  const now = Date.now();
  if (_soroswapUniverse.pairs.length > 0 && now - _soroswapUniverse.ts < SOROSWAP_UNIVERSE_TTL) {
    return _soroswapUniverse.pairs;
  }
  const lenRaw = await simulateContractCall(SOROSWAP_FACTORY, "all_pairs_length");
  const total = Number(scValToNative(lenRaw));
  if (!Number.isFinite(total) || total <= 0) return _soroswapUniverse.pairs;

  const idxs = Array.from({ length: total }, (_, i) => i);
  const addrs = await _parallelMap(idxs, async (i) => {
    const r = await simulateContractCall(SOROSWAP_FACTORY, "all_pairs", [
      nativeToScVal(i, { type: "u32" }),
    ]);
    return scValToNative(r);
  });

  // Resolve token ids per pair (cache these with the universe — they never change)
  const pairs = await _parallelMap(addrs.filter(Boolean), async (addr) => {
    const [t0raw, t1raw] = await Promise.all([
      simulateContractCall(addr, "token_0"),
      simulateContractCall(addr, "token_1"),
    ]);
    return { address: addr, token0: scValToNative(t0raw), token1: scValToNative(t1raw) };
  });

  const clean = pairs.filter(Boolean);
  if (clean.length > 0) _soroswapUniverse = { pairs: clean, ts: now };
  return _soroswapUniverse.pairs;
}

async function fetchSoroswap() {
  const universe = await _soroswapPairUniverse();
  const pools = [];
  let totalTvl = 0;

  const rows = await _parallelMap(universe, async (p) => {
    // Price first — most Soroswap pairs hold unpriceable junk tokens; skip
    // reserve reads for those to save RPC budget.
    const [price0, price1] = await Promise.all([
      _priceToken(p.token0),
      _priceToken(p.token1),
    ]);
    if (price0 == null && price1 == null) return null;

    const resRaw = await simulateContractCall(p.address, "get_reserves");
    const reserves = scValToNative(resRaw);
    // Decimals by the strict read (it throws, and the pool is left out of
    // this refresh) rather than a guess of 7; the symbols are for display.
    const [dec0, dec1, meta0, meta1] = await Promise.all([
      _decimals(p.token0),
      _decimals(p.token1),
      getTokenMetadata(p.token0).catch(() => null),
      getTokenMetadata(p.token1).catch(() => null),
    ]);
    const amt0 = Number(reserves?.[0] ?? 0n) / 10 ** dec0;
    const amt1 = Number(reserves?.[1] ?? 0n) / 10 ** dec1;

    // If only one side has a price, double it (balanced constant-product pool)
    let tvl;
    if (price0 != null && price1 != null) tvl = amt0 * price0 + amt1 * price1;
    else if (price0 != null) tvl = amt0 * price0 * 2;
    else tvl = amt1 * price1 * 2;

    const normSym = (meta, tok) => {
      const s = meta?.symbol;
      if (!s || s === "native") return tok === XLM_SAC ? "XLM" : (s || tok.slice(0, 6) + "…");
      return s;
    };
    const sym0 = normSym(meta0, p.token0);
    const sym1 = normSym(meta1, p.token1);
    return { ...p, sym0, sym1, tvl };
  }, 4);

  for (const r of rows) {
    if (!r) continue;
    totalTvl += r.tvl;
    pools.push({
      assets: [r.sym0, r.sym1],
      name: `${r.sym0} / ${r.sym1}`,
      tvlUSD: r.tvl,
      apy: null, // volume-based fee APR not available on-chain
      rewardApy: 0,
      feePct: 0.3, // Soroswap standard pair fee
      address: r.address,
      url: "https://soroswap.finance",
      note: `Classic 50/50 pool — provide equal values of ${r.sym0} + ${r.sym1}, ` +
        `earn 0.3% of every swap.`,
    });
  }
  pools.sort((a, b) => b.tvlUSD - a.tvlUSD);
  return {
    ...PROTOCOL_META.soroswap,
    totalTvlUSD: totalTvl,
    poolsShown: pools.length,
    poolsTotal: universe.length,
    hasApyData: false,
    apyNote: "Fee APY requires trade-volume data Soroswap serves only via a gated API.",
    pools,
  };
}

// ── Upshift ─────────────────────────────────────────────────────────────────

// Upshift's API has no filter: every call returns its whole list, every vault
// on every chain. On 2026-10-30 that was 164 vaults and 13.1 MB, taking 12-20
// s, for the 10 vaults on Stellar. Upshift recomputes TVL and APY once a day
// (metrics_last_updated is just after 00:00 UTC), so this is read hourly (see
// FETCHERS), not every minute.
//
// The wallet adapter (lib/adapters/upshift.js) keeps the same list, fetched
// hourly too, and both used to download it: 26 MB an hour. The card now reads
// the adapter's list, downloading it only when it's older than this. (That
// download has the adapter's 60-second time limit, body included, so a stalled
// one can't hold up the refresh loop.)
const UPSHIFT_LIST_MAX_AGE_MS = 55 * 60_000;

async function fetchUpshift() {
  const all = await UpshiftAdapter.stellarVaultList(UPSHIFT_LIST_MAX_AGE_MS);
  const vaults = all.filter((v) => v.is_visible);
  const pools = [];
  let totalTvl = 0;
  for (const v of vaults) {
    const tvl = Number(v.tvl || v.latest_reported_tvl || 0); // USD (verified)
    totalTvl += tvl;
    // The Total APY Upshift shows (lib/upshift-apy.js). reported_apy, which
    // this used, only the Gami vaults have.
    const shown = upshiftApy(v);
    const meta = v.stellar_vault_metadata || {};
    const depositSym = meta.deposit_token_symbol || "?";
    pools.push({
      assets: [depositSym],
      name: v.vault_name,
      tvlUSD: tvl,
      apy: shown ? shown.apy : null,
      apyDays: shown ? shown.days : null,
      rewardApy: 0,
      address: v.address,
      url: "https://app.upshift.finance",
      note: `Single-asset vault — deposit ${depositSym}, receive shares that grow ` +
        `as the strategy earns. No pair management needed.` +
        (shown ? ` APY: Upshift's Total APY over ${shown.days} days.` : ""),
    });
  }
  pools.sort((a, b) => b.tvlUSD - a.tvlUSD);
  return {
    ...PROTOCOL_META.upshift,
    totalTvlUSD: totalTvl,
    poolsShown: pools.length,
    poolsTotal: vaults.length,
    hasApyData: true,
    pools,
  };
}

// ── Sentora ─────────────────────────────────────────────────────────────────

// Sentora runs three vaults on the Stellar DeFi Hub, all the same contract
// type (identical WASM ca6b85a1…, same deployer). Reward rates are the ones
// Sentora publishes on stellardefihub.com/vaults — they are set by the
// curator off-chain, so they are quoted, not derived.
const SENTORA_VAULTS = [
  { asset: "XLM",   token: XLM_SAC,   vault: "CA54LVHMAY7HGLMVPN4W72XJB4OGKVZBZX26FWN6JD4P3HJFWQUQEHJO", rewardRate: 0.05, endsOn: "2026-11-09" },
  { asset: "USDC",  token: USDC_SAC,  vault: "CAHEWHOPPDBQYFMAOLDOXXGUX2BCR7EXP4CWYCRY3NEAJB35YPZMMJFF", rewardRate: 0.08, endsOn: "2026-11-19" },
  { asset: "PYUSD", token: PYUSD_SAC, vault: "CAQRAXBU6G4AAX4BZ7R4WLB62TSVAQFS5ZXJDVXRLAU2NZ2ZTGU5QOYB", rewardRate: 0.08, endsOn: "2026-11-19" },
];
const SENTORA_URL = "https://stellardefihub.com/vaults";

// A campaign's last day is endsOn (UTC). After it the vault pays no reward
// on new deposits: Sentora marks it "Campaign Complete · Rewards Claimable".
// The contracts hold no rate or term (they only take deposits and
// withdrawals), so the card can only tell from these dates. The card used
// to quote 5% and 8% for all three after their campaigns ended (XLM on
// 2026-11-09, USDC and PYUSD on 2026-11-19).
function sentoraCampaignEnded(v, now = Date.now()) {
  return now >= Date.parse(`${v.endsOn}T00:00:00Z`) + 24 * 60 * 60_000;
}

async function fetchSentora() {
  const pools = [];
  let totalTvl = 0;
  for (const v of SENTORA_VAULTS) {
    // A read that fails throws, and fails the refresh: the last good TVL is
    // served, marked stale. (getTokenBalance answered "0" when it couldn't
    // ask, so a vault showed $0 and the total dropped.)
    const balRaw = await getTokenBalanceStrict(v.token, v.vault);
    const dec = await _decimals(v.token);
    const amt = Number(balRaw) / 10 ** dec;
    const price = (await _priceToken(v.token)) || 0;
    const tvl = amt * price;
    totalTvl += tvl;
    pools.push({
      assets: [v.asset],
      name: `Sentora ${v.asset} Vault`,
      tvlUSD: tvl,
      // Sentora's published reward rate, not an on-chain derivation, and
      // only while its campaign runs.
      apy: sentoraCampaignEnded(v) ? null : v.rewardRate,
      apySource: "quoted",
      rewardApy: 0,
      address: v.vault,
      url: SENTORA_URL,
      campaignEndedOn: sentoraCampaignEnded(v) ? v.endsOn : null,
      note: sentoraCampaignEnded(v)
        ? `Campaign ended ${v.endsOn}: new ${v.asset} deposits don't earn the ` +
          `${(v.rewardRate * 100).toFixed(2)}% reward. Rewards earned in the campaign ` +
          `are claimable on the Stellar DeFi Hub.`
        : `Deposit ${v.asset} for a ${(v.rewardRate * 100).toFixed(2)}% reward rate ` +
          `published by Sentora, paid in ${v.asset} and claimable at term end ` +
          `(${v.endsOn}). Early withdrawal forfeits accrued rewards.`,
    });
  }
  pools.sort((a, b) => (b.tvlUSD || 0) - (a.tvlUSD || 0));
  return {
    ...PROTOCOL_META.sentora,
    totalTvlUSD: totalTvl,
    poolsShown: pools.length,
    poolsTotal: SENTORA_VAULTS.length,
    hasApyData: pools.some((p) => p.apy != null),
    apyNote: SENTORA_VAULTS.every((v) => sentoraCampaignEnded(v))
      ? "Sentora's campaigns have ended, so new deposits earn no reward until Sentora opens another. " +
        "Rewards earned in them are claimable on the Stellar DeFi Hub."
      : "Reward rates are published by Sentora (the curator) and quoted here as-is; they are not derived on-chain.",
    metricLabel: "Total TVL",
    pools,
  };
}

// ── Templar (markets + snapshots APIs; NEAR-settled, Stellar collateral) ────

// CoinGecko ids — every id below verified live against /simple/price on
// 2026-08-17. (The previous set used ticker-style ids like "ltc"/"ada"/"xrp"
// that CoinGecko doesn't recognize, and "doge" which resolves to an
// unrelated token — those collateral legs priced at $0 or garbage.)
const TEMPLAR_CG_IDS = {
  ibtc: "bitcoin", ixlm: "stellar", izec: "zcash", ixrp: "ripple",
  idoge: "dogecoin", iltc: "litecoin", iada: "cardano",
  iethhemibtc: "hemi-bitcoin",
  iethwbtc: "bitcoin",
  // FXRP is Flare's 1:1 XRP-backed wrapper — no CoinGecko listing; XRP ≈ fair
  iethfxrp: "ripple",
  stnear: "staked-near", // stNEAR trades ~1.5x NEAR — "near" underpriced it
  ixlmsolvbtc: "bitcoin", ixlmcetes: "cetes", ixlmustry: "etherfuse-ustry",
  // deJAAA / deJTRSY have no CoinGecko listing — priced via our own
  // pricing engine below using their Soroban contract ids.
  ixlmdejaaa: "soroban:dejaaa", ixlmdejtrsy: "soroban:dejtrsy",
};

// Soroban contract ids for collateral tokens CoinGecko doesn't list
// (sourced from rwa-catalog.json).
const TEMPLAR_SOROBAN_PRICE_IDS = {
  "soroban:dejaaa": "CC64WBDGS6QQP22QTTIACYIXT3WF7BBQEYOQPLTP7GTKYY7PZ74QYGSL",
  "soroban:dejtrsy": "CBI7UCH5KGSVQRO5H4SUCZUTZABCITZLRHQQZTWL2TK4RZ72TAR6IHRV",
};
const TEMPLAR_STABLE_BORROW = new Set(["usdc", "ixlmusdc", "iethusdc", "ixlmpyusd", "pyusd"]);

function templarSlugParts(deployment) {
  // e.g. "ixlm-ixlmusdc-1.v1.tmplr.near" -> { collat: "ixlm", borrow: "ixlmusdc" }
  const stem = deployment.split(".")[0].replace(/-\d+$/, "");
  const dash = stem.indexOf("-");
  return { collat: stem.slice(0, dash), borrow: stem.slice(dash + 1) };
}

function templarPretty(sym) {
  const map = {
    ibtc: "BTC", ixlm: "XLM", izec: "ZEC", ixrp: "XRP", idoge: "DOGE", iltc: "LTC",
    iada: "ADA", iethhemibtc: "hemiBTC", iethwbtc: "WBTC", iethfxrp: "FXRP",
    stnear: "stNEAR", ixlmusdc: "USDC", iethusdc: "USDC", ixlmpyusd: "PYUSD",
    ixlmsolvbtc: "SolvBTC", ixlmcetes: "CETES", ixlmustry: "USTRY",
    ixlmdejaaa: "deJAAA", ixlmdejtrsy: "deJTRSY",
  };
  return map[sym] || sym.toUpperCase();
}

async function fetchTemplar() {
  // One deadline for both requests and their bodies. A body read left
  // pending (see until-aborted.js) would hold the refresh loop, and with it
  // every protocol on the DeFi tab, for good.
  const signal = AbortSignal.timeout(15000);
  const [marketsRes, snapsRes] = await Promise.all([
    fetch("https://app.templarfi.org/api/markets", { signal }),
    fetch("https://app.templarfi.org/api/snapshots?domain=app", { signal }),
  ]);
  if (!marketsRes.ok || !snapsRes.ok) throw new Error("templar api unavailable");
  const marketsJson = await untilAborted(marketsRes.json(), signal);
  const snapsJson = await untilAborted(snapsRes.json(), signal);
  const configs = new Map();
  for (const m of marketsJson.markets || []) configs.set(m.deployment, m);

  // Collateral decimals by collateral (the deployment's first part), from
  // every market config Templar publishes, current and deprecated. A market
  // can have a snapshot but no config of its own: ixlmdejaaa-ixlmusdc-2 has
  // none, and the old fallback of 8 decimals read its 18-decimal deJAAA as
  // 10^10 times too much, so the card showed $3.98 quadrillion.
  const collatDecimalsBySlug = new Map();
  for (const m of [...(marketsJson.markets || []), ...(marketsJson.deprecatedMarkets || [])]) {
    const d = m?.configuration?.price_oracle_configuration?.collateral_asset_decimals;
    const { collat } = templarSlugParts(m?.deployment || "");
    if (Number.isInteger(d) && collat && !collatDecimalsBySlug.has(collat)) collatDecimalsBySlug.set(collat, d);
  }

  // Price the collateral legs via CoinGecko (verified id set above)
  const cgIds = [
    ...new Set(Object.values(TEMPLAR_CG_IDS).filter((id) => !id.startsWith("soroban:"))),
  ].join("%2C");
  let prices = { ...(fetchTemplar._lastPrices || {}) };
  try {
    const priceSignal = AbortSignal.timeout(12000);
    const pr = await fetch(
      `https://api.coingecko.com/api/v3/simple/price?ids=${cgIds}&vs_currencies=usd`,
      { signal: priceSignal }
    );
    if (pr.ok) {
      const fresh = await untilAborted(pr.json(), priceSignal);
      prices = { ...prices, ...fresh };
      fetchTemplar._lastPrices = prices;
    }
  } catch (_) {}
  // Belt-and-braces: XLM price from our own pricing engine if CG failed
  if (!prices.stellar?.usd) {
    try {
      const { priceSorobanToken } = require("./pricing-engine");
      const p = await priceSorobanToken("CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA");
      if (p?.usd) prices.stellar = { usd: p.usd };
    } catch (_) {}
  }

  // Stellar-side collateral tokens CoinGecko doesn't list (deJAAA, deJTRSY):
  // price through our own engine (SDEX / Soroswap aggregator).
  for (const [key, contractId] of Object.entries(TEMPLAR_SOROBAN_PRICE_IDS)) {
    if (prices[key]?.usd) continue; // cached from a previous cycle
    try {
      const { priceSorobanToken } = require("./pricing-engine");
      const p = await priceSorobanToken(contractId);
      if (p?.usd) {
        prices[key] = { usd: p.usd };
        fetchTemplar._lastPrices = prices;
      }
    } catch (_) {}
  }

  const pools = [];
  let totalTvl = 0;
  for (const entry of snapsJson.marketSnapshots || []) {
    const dep = entry.deployment || "";
    if (dep.startsWith("liqtest")) continue;
    const { collat, borrow } = templarSlugParts(dep);
    const cfg = configs.get(dep);
    const snap = entry.snapshot || {};

    const borrowDepositsUSD = TEMPLAR_STABLE_BORROW.has(borrow)
      ? Number(entry.totalDepositsRaw || 0)
      : Number(entry.totalDepositsRaw || 0) *
        (prices[TEMPLAR_CG_IDS[borrow]]?.usd || 0);

    // No decimals from the market's config or any other market with the same
    // collateral: leave the collateral out rather than guess (deposits count).
    const collatDecimals =
      cfg?.configuration?.price_oracle_configuration?.collateral_asset_decimals ??
      collatDecimalsBySlug.get(collat);
    const collatKnown = Number.isInteger(collatDecimals);
    const collatUnits = collatKnown ? Number(snap.collateral_asset_deposited || 0) / 10 ** collatDecimals : 0;
    const collatPrice = prices[TEMPLAR_CG_IDS[collat]]?.usd || 0;
    const collatUSD = collatUnits * collatPrice;

    const tvl = borrowDepositsUSD + collatUSD;
    if (!(tvl > 0)) continue;

    const supplyApy = Number(entry.yield || 0);
    const borrowApr = Number(snap.interest_rate || 0);
    const stellarSide = /xlm|cetes|ustry|dejaaa|dejtrsy/.test(collat + borrow);

    // Templar is cross-chain (NEAR-settled); this is a Stellar dashboard and
    // the card is labeled "TVL on Stellar" — only Stellar-side markets count
    // toward the headline number. Non-Stellar markets stay listed for
    // completeness but are excluded from the total.
    if (stellarSide) totalTvl += tvl;

    pools.push({
      assets: [templarPretty(borrow), templarPretty(collat)],
      name: `${templarPretty(borrow)} / ${templarPretty(collat)}`,
      tvlUSD: tvl,
      apy: supplyApy,
      rewardApy: 0,
      note:
        `Supply ${templarPretty(borrow)} to earn ${(supplyApy * 100).toFixed(2)}%; ` +
        `borrow against ${templarPretty(collat)} at ${(borrowApr * 100).toFixed(2)}% APR. ` +
        `$${Math.round(Number(entry.availableBalance || 0)).toLocaleString()} available to borrow.` +
        (collatKnown ? "" : ` ${templarPretty(collat)} collateral not valued (its decimals aren't published).`) +
        (stellarSide ? " Stellar-side assets." : " Non-Stellar deployment — excluded from Stellar TVL."),
      detail: {
        supplyApy, borrowApr,
        depositsUSD: borrowDepositsUSD,
        collateralUSD: collatUSD,
        availableUSD: Number(entry.availableBalance || 0),
      },
    });
  }
  pools.sort((a, b) => (b.tvlUSD || 0) - (a.tvlUSD || 0));

  return {
    ...PROTOCOL_META.templar,
    totalTvlUSD: totalTvl,
    poolsTotal: pools.length,
    hasApyData: true,
    pools,
  };
}
// Tests reach the Templar fetcher here, without running the refresh loop.
getSnapshot._fetchTemplar = fetchTemplar;
// ── Refresh orchestration ───────────────────────────────────────────────────

// protocolId -> { ts, value, error, lastAttempt }
const cache = new Map();

// ── K2 Lend (Aave-V3 port on Soroban by Kinetic) ────────────────────────────
// Rates and indexes are RAY-scaled (1e27) — verified live 2026-08-14 against
// app.k2lend.com (SolvBTC reserve: 0.10228 on-chain == 10.23% in their UI).

const K2_ROUTER =
  process.env.K2_ROUTER_CONTRACT ||
  "CCTUJZLYFAW7ZNQD2SXMUZIHBUUJJICYRKWLZJ6SK6TGNAWNXOJIV6J7";
const K2_RAY = 1e27;

async function k2View(contractId, method, args = []) {
  const rpc = require("./soroban-rpc");
  const { scValToNative } = require("@stellar/stellar-sdk");
  const r = await rpc.simulateContractCall(contractId, method, args);
  return r == null ? null : scValToNative(r);
}

async function fetchK2() {
  const { Address } = require("@stellar/stellar-sdk");
  const { priceSorobanToken } = require("./pricing-engine");
  const assets = await k2View(K2_ROUTER, "get_reserves_list");
  if (!Array.isArray(assets) || !assets.length) throw new Error("k2 reserves unavailable");

  const reserves = [];
  let supplied = 0, borrowed = 0;
  for (const asset of assets) {
    const d = await k2View(K2_ROUTER, "get_reserve_data", [new Address(asset).toScVal()]);
    if (!d) continue;
    let symbol = asset.slice(0, 4), decimals = 7;
    try { symbol = String(await k2View(asset, "symbol")).replace(/\0+$/, ""); } catch (_) {}
    if (symbol === "native") symbol = "XLM";
    try { decimals = Number(await k2View(asset, "decimals")); } catch (_) {}
    const denom = 10 ** decimals;
    const liqIdx = Number(d.liquidity_index) / K2_RAY;
    const borIdx = Number(d.variable_borrow_index) / K2_RAY;
    let aSupply = 0n, dSupply = 0n;
    try { aSupply = BigInt(await k2View(d.a_token_address, "total_supply")); } catch (_) {}
    try { dSupply = BigInt(await k2View(d.debt_token_address, "total_supply")); } catch (_) {}
    const suppliedUnits = (Number(aSupply) / denom) * liqIdx;
    const borrowedUnits = (Number(dSupply) / denom) * borIdx;
    let usd = null;
    // Second arg is an OPTIONS object ({ decimals }) — passing the symbol
    // string silently defaulted decimals to 7 on aggregator-fallback pricing.
    try { const p = await priceSorobanToken(asset, { decimals }); usd = p && p.usd != null ? p.usd : null; } catch (_) {}
    const suppliedUSD = usd != null ? suppliedUnits * usd : 0;
    const borrowedUSD = usd != null ? borrowedUnits * usd : 0;
    supplied += suppliedUSD;
    borrowed += borrowedUSD;
    reserves.push({
      symbol,
      suppliedUSD,
      borrowedUSD,
      supplyApy: Number(d.current_liquidity_rate) / K2_RAY,
      borrowApy: Number(d.current_variable_borrow_rate) / K2_RAY,
      utilization: suppliedUnits > 0 ? borrowedUnits / suppliedUnits : 0,
    });
  }

  return {
    ...PROTOCOL_META.k2,
    totalTvlUSD: supplied,
    poolsTotal: 1,
    hasApyData: true,
    pools: [{
      assets: reserves.map((r) => r.symbol),
      name: "Primary Market",
      tvlUSD: supplied,
      apy: null,
      rewardApy: 0,
      note: "Lending market — supply any listed asset to earn interest, or borrow against your deposits. Rates float with utilization.",
      reserves,
    }],
  };
}

// ── Etherfuse Stablebonds (aggregator: every Stellar venue holding the bonds) ─
// Reads the already-cached snapshots of other venues plus the RWA yield feed;
// registered last in FETCHERS so those caches are warm. Threshold-exempt.

const ETHERFUSE_SYMBOLS = ["CETES", "USTRY", "EUROB", "TESOURO", "KTB", "MXNE", "MXNe"];

function etherfuseMatch(name) {
  const up = String(name || "").toUpperCase();
  return ETHERFUSE_SYMBOLS.some((s) => up.includes(s.toUpperCase()));
}

async function fetchEtherfuse() {
  const pools = [];
  let totalTvl = 0;

  // 1) Bond yields from the RWA feed (issuance APY per bond).
  // rwa-yields.json nests entries under the top-level "stats" key, slugged
  // like "cetes-gcryug", with yield7d as a percent STRING ("4.88%") — there
  // is no numeric apy field. Read fresh from disk (the yield fetcher
  // rewrites the file at runtime; require() would serve a stale cache).
  let bondApy = {};
  try {
    const fs = require("fs");
    const path = require("path");
    const rwa = JSON.parse(
      fs.readFileSync(path.join(__dirname, "rwa-yields.json"), "utf8")
    );
    for (const [key, v] of Object.entries(rwa.stats || {})) {
      const up = key.toUpperCase();
      for (const s of ETHERFUSE_SYMBOLS) {
        if (!up.startsWith(s.toUpperCase() + "-")) continue;
        const raw = v && (v.apy ?? v.yield7d);
        const pct = typeof raw === "string" ? parseFloat(raw) : typeof raw === "number" ? raw : NaN;
        // fmtApy renders fractions (0.0488 → "4.88%")
        if (Number.isFinite(pct)) bondApy[s.toUpperCase()] = pct / 100;
      }
    }
  } catch (_) {}

  // 2) Cross-venue sweep of cached snapshots (blend reserves, AMM pairs)
  for (const venueId of ["blend", "aquarius", "soroswap"]) {
    const entry = cache.get(venueId);
    const venue = entry && entry.value;
    if (!venue || !Array.isArray(venue.pools)) continue;
    for (const pool of venue.pools) {
      const hitPool = etherfuseMatch(pool.name) || (pool.assets || []).some(etherfuseMatch);
      const hitReserves = (pool.reserves || []).some((r) => etherfuseMatch(r.symbol));
      if (!hitPool && !hitReserves) continue;
      const tvl = hitPool ? (pool.tvlUSD || 0)
        : (pool.reserves || []).filter((r) => etherfuseMatch(r.symbol))
            .reduce((s, r) => s + (r.suppliedUSD || 0), 0);
      totalTvl += tvl;
      pools.push({
        assets: pool.assets || [],
        name: `${pool.name} — via ${PROTOCOL_META[venueId].name}`,
        tvlUSD: tvl,
        apy: pool.apy ?? null,
        rewardApy: pool.rewardApy || 0,
        note: hitPool
          ? `Stablebond liquidity on ${PROTOCOL_META[venueId].name}. ${pool.note || ""}`.trim()
          : `Stablebond reserves inside this ${PROTOCOL_META[venueId].name} lending pool.`,
      });
    }
  }

  // 3) Standalone bond rows so every bond and its hold-to-earn APY is visible
  for (const s of ["CETES", "USTRY", "EUROB", "TESOURO", "KTB"]) {
    if (bondApy[s] == null) continue;
    pools.push({
      assets: [s],
      name: `${s} stablebond (hold to earn)`,
      tvlUSD: 0,
      apy: bondApy[s],
      rewardApy: 0,
      note: "Yield accrues to the token itself — no pool needed. Buy on the DEX or mint at etherfuse.com.",
    });
  }

  pools.sort((a, b) => (b.tvlUSD || 0) - (a.tvlUSD || 0));
  return {
    ...PROTOCOL_META.etherfuse,
    totalTvlUSD: totalTvl,
    poolsTotal: pools.length,
    hasApyData: true,
    pools,
  };
}

// The longest one fetcher may take before the loop moves on to the next.
// The loop runs the fetchers one after another, so a fetcher that never
// finished held every protocol at its last value until the server restarted.
// Cold, on 2026-11-23: Soroswap 39 s and SushiSwap 29 s (both list their
// pools from the chain first), Blend 14 s, Upshift 13 s, the rest under 5 s.
const FETCH_DEADLINE_MS = 2 * 60_000;

const FETCHERS = [
  { id: "blend", fn: fetchBlend, interval: 5 * 60_000 },
  { id: "aquarius", fn: fetchAquarius, interval: 60_000 },
  { id: "soroswap", fn: fetchSoroswap, interval: 15 * 60_000, deadline: 5 * 60_000 },
  { id: "sushiswap", fn: fetchSushi, interval: 5 * 60_000, deadline: 5 * 60_000 },
  // Hourly: 13 MB per call, numbers that change daily (see fetchUpshift).
  // After a failure, try again in 5 minutes; the last good list is still served.
  { id: "upshift", fn: fetchUpshift, interval: 60 * 60_000, retryInterval: 5 * 60_000 },
  { id: "sentora", fn: fetchSentora, interval: 5 * 60_000 },
  { id: "templar", fn: fetchTemplar, interval: 10 * 60_000 },
  { id: "k2", fn: fetchK2, interval: 5 * 60_000 },
  { id: "etherfuse", fn: fetchEtherfuse, interval: 5 * 60_000 },
];

let _refreshing = false;
// Fetchers still running past their deadline: id → their promise. One isn't
// started again until it has finished, so a stuck one can't pile up.
const _overdue = new Map();
let _deadlineForTests = null;

/** f.fn(), or a rejection once its deadline passes. */
function _runWithDeadline(f) {
  const ms = _deadlineForTests ?? f.deadline ?? FETCH_DEADLINE_MS;
  const run = Promise.resolve().then(() => f.fn());
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      _overdue.set(f.id, run);
      // Whatever it ends with is dropped: the next refresh reads afresh.
      run.catch(() => {}).finally(() => _overdue.delete(f.id));
      reject(new Error(`no answer within ${Math.round(ms / 1000)} s`));
    }, ms);
  });
  return Promise.race([run, deadline]).finally(() => clearTimeout(timer));
}

/** Tests: one deadline for every fetcher (null: their own), and none overdue. */
function _setDeadlineForTests(ms) {
  _deadlineForTests = ms;
  _overdue.clear();
}

// opts.only: refresh just these protocol ids (tests).
async function refreshOnce(opts = {}) {
  if (_refreshing) return;
  _refreshing = true;
  try {
    for (const f of FETCHERS) {
      if (opts.only && !opts.only.includes(f.id)) continue;
      const entry = cache.get(f.id);
      // A fetcher with a retryInterval tries again sooner after a failure.
      const wait = entry?.error != null && f.retryInterval ? f.retryInterval : f.interval;
      const due = !entry || Date.now() - (entry.lastAttempt || 0) >= wait;
      if (!due) continue;
      const prev = entry || {};
      if (_overdue.has(f.id)) {
        // Its last run is still going: keep the last good value, as after a failure.
        cache.set(f.id, { ...prev, error: prev.error || "still waiting on the last refresh", lastAttempt: Date.now() });
        continue;
      }
      cache.set(f.id, { ...prev, lastAttempt: Date.now() });
      try {
        const value = await _runWithDeadline(f);
        cache.set(f.id, { ts: Date.now(), value, error: null, lastAttempt: Date.now() });
      } catch (e) {
        const stale = prev.value && Date.now() - (prev.ts || 0) < STALE_GRACE;
        cache.set(f.id, {
          ts: prev.ts || 0,
          value: stale ? prev.value : null,
          error: e.message?.slice(0, 200) || "fetch failed",
          lastAttempt: Date.now(),
        });
        console.warn(`[defi-explorer] ${f.id} refresh failed: ${e.message?.slice(0, 120)}`);
      }
    }
  } finally {
    _refreshing = false;
  }
}

function start() {
  refreshOnce().catch(() => {});
  setInterval(() => refreshOnce().catch(() => {}), REFRESH_INTERVAL);
}

// ── Public read API (request path — cache only, never fetches) ──────────────


// ── Deep links to each pool on its own protocol's site ──────────────────
// VERIFIED patterns (read from each app's client-side router):
//   Blend    pathname "/dashboard", query { poolId }   -> /dashboard?poolId=<C…>
//   Aquarius route table amm.pool = ":poolAddress"     -> /pools/<C…>
// Everything else intentionally links to the protocol's pool/vault list:
// those apps are client-rendered and a wrong path returns HTTP 200 with an
// empty page, so a guessed deep link would fail silently. Better a correct
// list page than a broken direct link.
function poolDeepLink(protocolId, pool) {
  const addr = pool && (pool.address || pool.poolContractId);
  switch (protocolId) {
    case "blend":
      return addr ? `https://mainnet.blend.capital/dashboard?poolId=${addr}` : "https://mainnet.blend.capital";
    case "aquarius":
      return addr ? `https://aqua.network/pools/${addr}` : "https://aqua.network/pools";
    case "sentora":
      return "https://stellardefihub.com/vaults";
    case "templar":
      return "https://app.templarfi.org/markets";
    case "upshift":
      return "https://app.upshift.finance";
    case "k2":
      return "https://app.k2lend.com/#markets";
    case "sushiswap":
      return "https://www.sushi.com/stellar/explore/pools";
    case "soroswap":
      return "https://soroswap.finance";
    default:
      return null;
  }
}

// Tests reach the Blend card and the cache here, without the refresh loop.
getSnapshot._fetchBlend = fetchBlend;
getSnapshot._cache = cache;

function getSnapshot(opts = {}) {
  const includeAll = Boolean(opts.full);
  const protocols = [];
  for (const f of FETCHERS) {
    const entry = cache.get(f.id);
    if (entry?.value) {
      const v = entry.value;
      const exempt = Boolean(PROTOCOL_META[f.id]?.thresholdExempt);
      // Fetchers keep ALL pools (sorted desc); the threshold is applied here
      // so the summary stays clean while detail pages can show everything.
      const sorted = [...(v.pools || [])].sort((a, b) => (b.tvlUSD || 0) - (a.tvlUSD || 0));
      // The floor applies to EVERY non-exempt pool. (A blanket `|| p.reserves`
      // exemption let permissionless dust/spam Blend pools into the default
      // view — and into the index page's "Top APY" cell.) A `closed` pool
      // (no deposits) stays out of it too; the detail page still lists it.
      const open = sorted.filter((p) => !p.closed);
      const visible = exempt ? open : open.filter((p) => (p.tvlUSD || 0) >= MIN_POOL_TVL_USD);
      // Attach a link to each pool on the protocol's own site. Pool-level
      // `url` set by a fetcher wins; otherwise derive it.
      const withLinks = (list) => list.map((p) => ({ ...p, url: p.url || poolDeepLink(f.id, p) }));
      protocols.push({
        ...v,
        pools: includeAll ? withLinks(sorted) : withLinks(visible),
        poolsShown: visible.length,
        poolsTotal: v.poolsTotal ?? sorted.length,
        lastUpdated: entry.ts ? new Date(entry.ts).toISOString() : null,
        stale: entry.error != null,
      });
    } else {
      // Not yet loaded (first boot) or hard-failed past grace — surface the
      // card with meta so the page structure is complete.
      protocols.push({
        ...PROTOCOL_META[f.id],
        totalTvlUSD: null,
        poolsShown: 0,
        poolsTotal: null,
        pools: [],
        loading: entry?.error == null,
        error: entry?.error || null,
        lastUpdated: null,
      });
    }
  }
  // Highest-TVL protocols first (nulls last)
  protocols.sort((a, b) => (b.totalTvlUSD || -1) - (a.totalTvlUSD || -1));
  return {
    thresholdUSD: MIN_POOL_TVL_USD,
    protocols,
    generatedAt: new Date().toISOString(),
  };
}

function getProtocolDetail(id) {
  const snap = getSnapshot({ full: true });
  return snap.protocols.find((p) => p.id === id) || null;
}

function _resetForTests() {
  cache.clear();
  _refreshing = false;
  _decimalsCache.clear();
  _sushiPools.clear();
  _sushiNoPool.clear();
}

module.exports = { start, getSnapshot, getProtocolDetail, refreshOnce, _resetForTests, _setDeadlineForTests, _sushiDeps, MIN_POOL_TVL_USD };
