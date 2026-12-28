require("dotenv").config();
const express = require("express");
const cors = require("cors");
const StellarSdk = require("@stellar/stellar-sdk");
const path = require("path");

// Soroban integration modules
const historyDb = require("./lib/history-db");
const { resolveSorobanTokens, resolveCustomToken, getRegistry } = require("./lib/token-resolver");
const { discoverSorobanTokens } = require("./lib/contract-discovery");
const { isKnownSAC, classicForSAC, classicMatches, resolveSacAsset } = require("./lib/sac-mapping");
const pricingEngine = require("./lib/pricing-engine");
const SolvProtocolAdapter = require("./lib/adapters/solv-protocol");
const BlendAdapter = require("./lib/adapters/blend");
const AquariusAdapter = require("./lib/adapters/aquarius");
const AquariusLocksAdapter = require("./lib/adapters/aquarius-locks");
const TemplarAdapter = require("./lib/adapters/templar");
const UpshiftAdapter = require("./lib/adapters/upshift");
const LPPositionsAdapter = require("./lib/adapters/lp-positions");
const LPDiscoveryAdapter = require("./lib/adapters/lp-discovery");
const SentoraAdapter = require("./lib/adapters/sentora");
const PhoenixAdapter = require("./lib/adapters/phoenix");
const snapshotScheduler = require("./lib/snapshot-scheduler");
const rwaYieldFetcher = require("./lib/rwa-yield-fetcher");
const K2Adapter = require("./lib/adapters/k2");
const ClassicPoolsAdapter = require("./lib/adapters/classic-pools");
const defiExplorer = require("./lib/defi-explorer");
const { dropFallbackLpDuplicates } = require("./lib/lp-duplicates");
const fxEfficiency = require("./lib/fx-efficiency");
const createPublicApiRoutes = require("./lib/public-api-routes");
const { contractCall } = require("./lib/contract-call");
const { resolveNfts } = require("./lib/nft-resolver");
const { resolveSorobanCollectibles } = require("./lib/collectibles-resolver");
const { getTickerPrices } = require("./lib/price-ticker");
const { cleanLabel } = require("./lib/sanitize");
const { classicSupply } = require("./lib/horizon-supply");
const historyExport = require("./lib/history-export");
const { xlmAvailable } = require("./lib/xlm-available");
const { lookalikes } = require("./lib/lookalike");
const { describe } = require("./lib/describe");

const app = express();
// Railway/Cloudflare terminate TLS one hop in front of us. Without this,
// req.ip resolves to the proxy's IP and rate-limiting buckets every user
// into one shared quota.
// Railway/Cloudflare terminate TLS in front of us. The hop count is an env var
// because with Cloudflare ALSO in front of Railway it is two hops, not one — and
// if it is wrong, req.ip resolves to the proxy's IP and the entire site shares a
// single 60-requests-per-minute bucket. /api/health echoes the resolved req.ip
// so this can be measured against the real deployment rather than guessed. The
// default is unchanged.
app.set("trust proxy", parseInt(process.env.TRUST_PROXY_HOPS || "1", 10));
// Express advertises itself by default; there is no reason to name the framework
// and its version range to every caller.
app.disable("x-powered-by");
// Security headers, including the CSP. Installed before anything that can
// respond, so every route and static file carries them.
require("./lib/security-headers").installSecurityHeaders(app);
app.use(cors());
// Cap request body size so a rogue POST can't exhaust memory.
app.use(express.json({ limit: "50kb" }));
// Static assets. HTML files are told not to cache so that after a deploy
// (Railway push), users don't stay on an old bundle until they hard-refresh.
// Everything else (images, css, static json, etc.) uses default caching.
app.use(express.static(path.join(__dirname, "public"), {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith(".html")) {
      res.setHeader("Cache-Control", "no-cache, must-revalidate");
    }
  },
}));

// Per-IP rate limit applied to the entire API surface. Public routes previously
// used this only selectively; internal routes had no limit. Apply globally.
const { rateLimitMiddleware } = require("./lib/api-keys");
app.use("/api/v1", rateLimitMiddleware);

// Every /api/v1/account/:address/... route takes a Stellar account (G…),
// checked here, checksum included, before any of them runs. A mistyped
// address gets "Invalid Stellar address" (400) instead of a 500.
const { requireAccountAddress } = require("./lib/account-address");
app.use("/api/v1/account/:address", requireAccountAddress);

// Same-origin gate for endpoints we don't want casually integrated by external
// callers (leaderboards + wallet-tracking POST). The SPA hits these from the
// same origin so it works transparently; external scrapers/apps get 403.
// Not a hard defense — Origin/Referer can be spoofed — but a real speedbump
// against accidental integration.
// Overridable so preview deploys work without a code change. Both hostnames
// below are live and serve this app; note that /api/docs used to advertise
// moonshotbank-production.up.railway.app, which is a dead Railway app (404
// "Application not found") — that reference is fixed, not added here.
const DEFAULT_ALLOWED_ORIGINS = [
  "https://stellarscope.xyz",
  "https://www.stellarscope.xyz",
  "https://stellarscope-production.up.railway.app",
  "http://localhost:4000",
  "http://127.0.0.1:4000",
];
const ALLOWED_ORIGINS = new Set(
  (process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .concat(DEFAULT_ALLOWED_ORIGINS)
);

function sameOriginOnly(req, res, next) {
  const origin = req.get("Origin");
  const referer = req.get("Referer");
  const refererOrigin = referer ? referer.split("/").slice(0, 3).join("/") : null;
  // Sec-Fetch-Site is sent by every current browser and cannot be forged by
  // page JavaScript. It matters because browsers send NO Origin header on
  // same-origin GETs, so the two gated GET routes below depended entirely on
  // Referer — which is why users with referrer-stripping extensions got a
  // permanent 403 on both leaderboards. Additive: Origin/Referer still work,
  // so browsers too old to send it are unaffected.
  const fetchSite = req.get("Sec-Fetch-Site");
  const ok = fetchSite === "same-origin"
          || (origin && ALLOWED_ORIGINS.has(origin))
          || (refererOrigin && ALLOWED_ORIGINS.has(refererOrigin));
  if (ok) return next();
  return res.status(403).json({
    error: "This endpoint is only reachable from the Stellar Scope UI.",
  });
}

// One address validator, used by every route that accepts an address. The old
// `startsWith("G") && length === 56` check let through lowercase letters and the
// digits 0/1, which are not in the base32 alphabet, and passed them to Horizon.
const STELLAR_ADDRESS_RE = /^G[A-Z2-7]{55}$/;
function validAddress(address) {
  return typeof address === "string" && STELLAR_ADDRESS_RE.test(address);
}
// A 50 kB JSON body holds roughly 800 addresses. The UI has no path to more
// than a handful, and each address costs a Horizon load plus nine adapters.
const MAX_ADDRESSES_PER_REQUEST = 25;

// ── Test seam ───────────────────────────────────────────────────────────────
// Route tests must not reach Horizon, CoinGecko or nine DeFi adapters. Every
// upstream call in POST /api/v1/portfolio goes through _deps (and the
// Horizon, XLM price and Soroban token calls in fetchPortfolioForScheduler), and
// __setTestDeps() is the only way to replace them — a no-op unless
// NODE_ENV === "test", so it cannot be reached in production.
const _deps = {
  getHorizon: (...a) => getHorizon(...a),
  getXLMPrice: (...a) => getXLMPrice(...a),
  collectDefiPositions: (...a) => collectDefiPositions(...a),
  resolveSorobanTokens: (...a) => resolveSorobanTokens(...a),
  discoverSorobanTokens: (...a) => discoverSorobanTokens(...a),
  primeKnownPrices: (...a) => pricingEngine.primeKnownPrices(...a),
};
function __setTestDeps(overrides) {
  if (process.env.NODE_ENV !== "test") return;
  Object.assign(_deps, overrides);
}

// Mainnet only — read-only portfolio tracker
const HORIZON_URL = "https://horizon.stellar.org";

function getHorizon() {
  return new StellarSdk.Horizon.Server(HORIZON_URL);
}

const horizon = getHorizon();

// Protocol adapter registry — add new adapters here.
// LPDiscoveryAdapter auto-discovers positions in Aquarius (HTTP API) and
// Soroswap (factory enumeration). LPPositionsAdapter reads SushiSwap V3
// positions from the position-manager contract and keeps a hardcoded-pool
// fallback for anything discovery misses (e.g. nascent protocols).
// PhoenixAdapter reads every Phoenix pool from its factory.
const PROTOCOL_ADAPTERS = [
  BlendAdapter,
  K2Adapter,
  AquariusAdapter,
  AquariusLocksAdapter,
  TemplarAdapter,
  SolvProtocolAdapter,
  UpshiftAdapter,
  SentoraAdapter,
  PhoenixAdapter,
  LPDiscoveryAdapter,
  LPPositionsAdapter,
  // Stellar's built-in AMM pools: the wallet's pool-share trustlines.
  ClassicPoolsAdapter,
];

// Query every configured protocol adapter for a wallet's DeFi positions —
// IN PARALLEL, each capped at ADAPTER_TIMEOUT_MS so one slow protocol API
// can't stall the whole response. (Sequential adapter calls were the main
// reason wallet loads took tens of seconds: 9 adapters × N wallets ×
// network latency, all serial.)
const ADAPTER_TIMEOUT_MS = parseInt(process.env.ADAPTER_TIMEOUT_MS || "8000", 10);

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Keep the Soroswap pair universe warm so LP discovery never pays the
// multi-second factory enumeration on a user's request. Refresh slightly
// inside the adapter's 1h cache TTL.
const { warmSoroswapUniverse } = require("./lib/adapters/lp-discovery");
// Only warm on a real server boot. Requiring this module from a test must not
// fire network calls, and must not leave a live interval holding the event loop
// open (node --test would never exit).
if (require.main === module) {
  warmSoroswapUniverse().catch(() => {});
  setInterval(() => warmSoroswapUniverse().catch(() => {}), 50 * 60_000).unref?.();
}

// Last-known-good adapter results, keyed `${address}:${adapterName}`.
// When an adapter times out or errors, we serve its recent result instead
// of silently dropping the whole protocol from the portfolio — a user's
// $50k LP position must not vanish for one refresh because an RPC was slow.
const ADAPTER_STALE_TTL_MS = parseInt(process.env.ADAPTER_STALE_TTL_MS || "600000", 10); // 10 min
const _adapterResultCache = new Map();

async function collectDefiPositions(address, xlmPrice) {
  const defiPositions = [];
  const defiByPool = []; // grouped data (Blend, K2, ...)
  let totalUSD = 0;
  const degraded = []; // adapters that failed AND had no fresh fallback

  const configured = PROTOCOL_ADAPTERS.filter((a) => a.isConfigured());
  const results = await Promise.allSettled(
    configured.map((a) =>
      withTimeout(a.getPositions(address, { xlmPrice }), a.timeoutMs || ADAPTER_TIMEOUT_MS, a.name || "adapter")
    )
  );

  const entries = []; // { adapter, positions, stale }, one per adapter that answered
  results.forEach((r, i) => {
    const name = configured[i].name || "adapter";
    const cacheKey = `${address}:${name}`;
    let positions = null;
    let stale = false;

    if (r.status === "fulfilled") {
      positions = r.value || [];
      _adapterResultCache.set(cacheKey, { positions, ts: Date.now() });
    } else {
      const cached = _adapterResultCache.get(cacheKey);
      if (cached && Date.now() - cached.ts < ADAPTER_STALE_TTL_MS) {
        positions = cached.positions;
        stale = true;
        console.warn(`${name} adapter failed (${r.reason?.message}) — serving positions cached ${Math.round((Date.now() - cached.ts) / 1000)}s ago`);
      } else {
        degraded.push(name);
        console.error(`${name} adapter error (no fresh fallback):`, r.reason?.message);
        return;
      }
    }

    entries.push({ adapter: configured[i], positions, stale });
    // Adapters may attach grouped pool data via the __blendPoolGroups
    // property — pass through for the per-pool table. (Groups carry their
    // own protocol id; "blend" is only the default for legacy groups.)
    if (Array.isArray(positions.__blendPoolGroups)) {
      for (const g of positions.__blendPoolGroups) {
        defiByPool.push({ protocol: "blend", ...g });
      }
    }
  });

  // A pool LP Positions found that another adapter reports counts once.
  for (const { positions, stale } of dropFallbackLpDuplicates(entries)) {
    for (const pos of positions) {
      totalUSD += pos.valueUSD || 0;
      defiPositions.push(stale ? { ...pos, stale: true } : pos);
    }
  }

  return { defiPositions, defiByPool, totalUSD, degraded };
}

// ── Price Engine ──────────────────────────────────────────────────────────────

// XLM/USD lives in lib/xlm-price.js: Stellar's own DEX first, then CoinGecko.
// (It used to come from the Freighter backend, whose feed went stale.)
const { getXLMPrice } = require("./lib/xlm-price");

// A classic asset's price from Stellar's order books (the pricing engine's
// "sdex" layer): its XLM book, or its USDC book when the XLM book has no
// usable mid price. See lib/sdex-price.js.
const { createSdexPricer } = require("./lib/sdex-price");
const getAssetPriceViaSDEX = createSdexPricer({ horizon, getXLMPrice });

// A wallet's trustlines are priced PRICE_CONCURRENCY at a time. One after
// another, a wallet with 572 non-empty trustlines took 80 s to load cold on
// the live site; eight at a time, the same prices come back in about 16 s.
// It's the same requests (order books, CoinGecko's batch, AMM pools), only
// overlapped.
const PRICE_CONCURRENCY = 8;

/** "CODE:ISSUER" → the pricing engine's price (or null), for every non-empty trustline. */
async function priceTrustlines(accountBalances) {
  const keys = [...new Set(
    (accountBalances || [])
      .filter((b) => b.asset_type !== "native" && b.asset_type !== "liquidity_pool_shares" && parseFloat(b.balance) !== 0)
      .map((b) => `${b.asset_code}:${b.asset_issuer}`)
  )];
  const prices = new Map();
  let next = 0;
  async function worker() {
    while (next < keys.length) {
      const key = keys[next++];
      const [code, issuer] = key.split(":");
      prices.set(key, await pricingEngine.priceClassicAsset({ priceViaSDEX: getAssetPriceViaSDEX }, code, issuer));
    }
  }
  await Promise.all(Array.from({ length: Math.min(PRICE_CONCURRENCY, keys.length) }, worker));
  return prices;
}

// ── Known stablecoins (shortcut pricing) ─────────────────────────────────────

const STABLECOINS = {
  "USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN": 1.0,
  "USDC:GDQOE23CFSUMSVQK4Y5JHPPYK73VYCNHZHA7ENKCV37P6SUEO6XQBKPP": 1.0,
  "yUSDC:GDGTVWSM4MGS4T7Z6W4RPWOCHE2I6FDFDZQI3D2URRQMHI4BSFS7SN2F": 1.0,
};

function isStablecoin(code, issuer) {
  return STABLECOINS[`${code}:${issuer}`] !== undefined;
}

/**
 * Filter Soroban-discovered tokens to remove SAC entries that double-count a
 * classic asset already present in `balances`. Returns the filtered array.
 *
 * Why: well-known SAC contracts (XLM SAC, USDC SAC) wrap the same underlying
 * economic asset as their classic counterpart. Probe-based discovery finds
 * them; the classic-side fetch already finds the underlying. Without filtering,
 * a wallet with 100 native XLM appears as 200 XLM (100 native + 100 SAC).
 *
 * Every address here is a G-account (discovery refuses anything else), and a
 * SAC's balance() of a G-account reads its trustline, so a discovered SAC row
 * is never a holding of its own: it is either the classic balance already in
 * `balances`, or a stale discovery-cache row for a trustline that is now
 * empty. Both are dropped. (Before SACs were priced, a stale row was merely
 * an unpriced line; priced, it would be phantom value.)
 */
async function dedupSACsAgainstClassicBalances(discoveredTokens, classicBalances) {
  if (!Array.isArray(discoveredTokens) || discoveredTokens.length === 0) {
    return discoveredTokens || [];
  }
  // Every classic asset deterministically owns exactly ONE Stellar Asset
  // Contract, and the SAC's balance() of a G-account just reads the same
  // trustline — a "discovered" balance there is the identical holding seen
  // through the Soroban interface, never a second position. Derive the SAC
  // id for each non-zero classic balance and drop those contracts.
  // (The previous hardcoded SAC_TO_CLASSIC map missed PYUSD entirely, and
  // its type comparison — "token" vs "credit_alphanum4" — never matched,
  // so USDC/USDT0/PYUSD were all double-counted in wallet totals.)
  const sacIds = new Set();
  for (const b of classicBalances || []) {
    if (parseFloat(b.balance || "0") <= 0) continue;
    try {
      if (b.type === "native") {
        sacIds.add(StellarSdk.Asset.native().contractId(StellarSdk.Networks.PUBLIC));
      } else if (b.type === "token" && b.asset && b.asset.code && b.asset.issuer) {
        sacIds.add(
          new StellarSdk.Asset(b.asset.code, b.asset.issuer).contractId(StellarSdk.Networks.PUBLIC)
        );
      }
    } catch (_) {
      // Malformed code/issuer — nothing to dedupe against.
    }
  }
  const remaining = discoveredTokens.filter((tok) => {
    const cid = tok && tok.asset && tok.asset.contractId;
    return !cid || !sacIds.has(cid);
  });
  // Any other SAC (one whose trustline is empty or gone). Checked in
  // parallel; a row that can't be checked is kept, as before.
  const isSac = await Promise.all(
    remaining.map((tok) => (tok && tok.asset && tok.asset.contractId ? resolveSacAsset(tok.asset.contractId) : null))
  );
  return remaining.filter((_, i) => !isSac[i]);
}

// ── API Routes ────────────────────────────────────────────────────────────────

// A promise started before it's needed, with its outcome caught at once:
// settled(p) resolves to { value } or { error }; unsettled(r) gives the value
// back or throws the error, where the code would have awaited p.
function settled(promise) {
  return promise.then((value) => ({ value }), (error) => ({ error }));
}
function unsettled(r) {
  if (r.error) throw r.error;
  return r.value;
}

// Full portfolio summary
app.get("/api/v1/account/:address", async (req, res) => {
  try {
    const { address } = req.params;
    const h = getHorizon();

    if (!validAddress(address)) {
      return res.status(400).json({ error: "Invalid Stellar address" });
    }

    const account = await h.loadAccount(address);
    const xlmPrice = await getXLMPrice();
    // One batched CG call for the whole known-token universe — the
    // per-asset pricing below is sequential, and unprimed cold caches
    // meant a burst of single-id calls that rate-limited into fallback
    // prices (the "wrong total on first load" bug).
    await pricingEngine.primeKnownPrices();

    // The Soroban token reads and the DeFi adapters don't need the classic
    // balances, so they start now and run while the trustlines are priced
    // (11 s for a wallet with 800 spam trustlines) instead of one after
    // another after it. Each is settled at once: a read that fails before
    // it's awaited would otherwise be an unhandled rejection.
    const sorobanRead = settled(resolveSorobanTokens(address));
    const discoveryRead = settled(discoverSorobanTokens(address));
    const defiRead = settled(collectDefiPositions(address, xlmPrice));

    // Process balances
    const balances = [];
    let totalValueUSD = 0;
    const trustlinePrices = await priceTrustlines(account.balances);

    for (const bal of account.balances) {
      const amount = parseFloat(bal.balance);

      if (bal.asset_type === "native") {
        // reserved: the minimum balance; inOffers: XLM in open DEX offers.
        // available: what a payment can send.
        const { reserved, inOffers, available } = xlmAvailable(account, bal);
        const valueUSD = amount * xlmPrice.usd;
        totalValueUSD += valueUSD;

        balances.push({
          type: "native",
          asset: { code: "XLM", issuer: null, domain: "stellar.org", logo: null },
          balance: bal.balance,
          available,
          reserved,
          inOffers,
          valueUSD: valueUSD,
          price: xlmPrice,
        });
      } else if (bal.asset_type === "liquidity_pool_shares") {
        // LP position — we'll resolve this separately
        balances.push({
          type: "lp_share",
          poolId: bal.liquidity_pool_id,
          shares: bal.balance,
          valueUSD: 0, // Will be enriched
        });
      } else {
        // Standard trustline token. Skip empty trustlines (drained tokens
        // like USDx) so they don't clutter the wallet view.
        if (amount === 0) continue;

        const code = bal.asset_code;
        const issuer = bal.asset_issuer;
        let price = null;
        let valueUSD = 0;

        price = trustlinePrices.get(`${code}:${issuer}`) ?? null;
        if (price) valueUSD = amount * price.usd;

        totalValueUSD += valueUSD;

        balances.push({
          type: "token",
          asset: {
            code,
            issuer,
            domain: null,
            logo: null,
          },
          balance: bal.balance,
          valueUSD,
          price,
          trustline: {
            limit: bal.limit,
            authorized: bal.is_authorized,
          },
        });
      }
    }

    // ── Soroban token balances (SolvBTC, etc.) ──────────────────────────────
    let sorobanTokens = [];
    try {
      sorobanTokens = unsettled(await sorobanRead);
      for (const st of sorobanTokens) {
        totalValueUSD += st.valueUSD || 0;
        balances.push(st);
      }
    } catch (e) {
      console.error("Soroban token resolution error:", e.message);
    }

    // ── Auto-discovered Soroban tokens (not in the static registry) ─────────
    // Scans the wallet's invoke_host_function history for SEP-41 token
    // contracts and queries balances. Cached per address (5 min default).
    let discoveredTokens = [];
    try {
      const rawDiscovered = unsettled(await discoveryRead);
      // Deduplicate well-known SAC contracts (XLM SAC, USDC SAC) against the
      // classic balances already in `balances` to avoid showing the same
      // economic asset twice.
      discoveredTokens = await dedupSACsAgainstClassicBalances(rawDiscovered, balances);
      for (const dt of discoveredTokens) {
        totalValueUSD += dt.valueUSD || 0;
        balances.push(dt);
      }
    } catch (e) {
      console.error("Soroban token discovery error:", e.message);
    }

    // ── DeFi positions (SushiSwap V3, Solv vaults, etc.) ─────────────────
    // All protocol adapters queried in parallel with a per-adapter timeout
    // (started above).
    const { defiPositions, defiByPool, totalUSD: defiTotalUSD, degraded: defiDegraded } =
      unsettled(await defiRead);
    totalValueUSD += defiTotalUSD;

    // Sort by value descending
    balances.sort((a, b) => (b.valueUSD || 0) - (a.valueUSD || 0));

    const responseData = {
      address,
      network: "mainnet",
      totalValueUSD,
      xlmPrice,
      balanceCount: balances.length,
      balances,
      defiPositions,
      defiByPool,
      defiDegraded,
      defiProtocols: PROTOCOL_ADAPTERS.filter((a) => a.isConfigured()).map((a) => ({
        id: a.protocolId,
        name: a.name,
        type: a.type,
      })),
      sorobanTokenCount: sorobanTokens.length + discoveredTokens.length,
      subentryCount: account.subentry_count,
      lastModifiedLedger: account.last_modified_ledger,
      lastUpdated: new Date().toISOString(),
    };

    res.json(responseData);
  } catch (e) {
    if (e.response && e.response.status === 404) {
      return res.status(404).json({ error: "Account not found on Stellar network" });
    }
    console.error("Account fetch error:", e.message);
    res.status(500).json({ error: "Failed to fetch account data" });
  }
});

// Transaction history
// Two kinds of operation other accounts send a wallet unasked are left out
// of the Transactions tab unless asked for (?all=1):
// - "dust": an incoming XLM payment under DUST_XLM. On 2026-11-24 one
//   wallet's latest 200 payments were all 0.0000001 or 0.0001 XLM, from
//   dozens of senders, several of them look-alike addresses (the same last
//   four characters). That's address poisoning: the sender hopes the owner
//   copies its address from the history instead of the real one.
// - "claimable": a claimable balance another account created for it (the
//   same wallet's next 31: 0.003 to 0.01 of tokens like AVLX, VTRX, NXR).
//   Those still unclaimed are on the Claimable tab.
// The tab shows the 30 latest operations, so it showed nothing else.
const DUST_XLM = 0.01;
// Horizon pages of 200 read at most to fill one page of the tab.
const HISTORY_SCAN_PAGES = 5;

/** "dust", "claimable", or null for an operation the wallet's history shows. */
function unsolicitedKind(op, address) {
  if (op.type === "payment" && op.to === address && op.from !== address
    && op.asset_type === "native" && parseFloat(op.amount) < DUST_XLM) return "dust";
  if (op.type === "create_claimable_balance" && op.source_account !== address) return "claimable";
  return null;
}

/** The record, with lookalikeOf when its counterparty looks like an address the wallet paid (lib/lookalike.js). */
function withLookalike(record, marks) {
  const of = marks.get(record.id);
  return of ? { ...record, lookalikeOf: of } : record;
}

/**
 * The record, with the operation in one plain sentence (lib/describe.js):
 * description, protocol (null when none) and descriptionRule.
 */
function withDescription(record, op, address, marks) {
  const d = describe(op, { address, lookalikeOf: marks.get(op.id) || null, dustBelowXLM: DUST_XLM });
  return { ...record, description: d.text, protocol: d.protocol, descriptionRule: d.rule };
}
function historyRecord(op) {
  return {
    id: op.id,
    type: op.type,
    createdAt: op.created_at,
    transactionHash: op.transaction_hash,
    ...(op.type === "payment" && {
      from: op.from,
      to: op.to,
      amount: op.amount,
      assetCode: op.asset_code || "XLM",
      assetIssuer: op.asset_issuer || null,
    }),
    // Both kinds of path payment: strict send had none of these, so its row
    // read "Swap XLM → XLM" with no amount.
    ...((op.type === "path_payment_strict_receive" || op.type === "path_payment_strict_send") && {
      from: op.from,
      to: op.to,
      amount: op.amount,
      sourceAmount: op.source_amount,
      assetCode: op.asset_code || "XLM",
      sourceAssetCode: op.source_asset_code || "XLM",
    }),
    // All three kinds of offer. A buy offer's amount is of the asset it buys,
    // priced in the one it sells (Horizon's fields); a sell offer's and a
    // passive one's the other way round. A passive offer has no offer id.
    ...((op.type === "manage_sell_offer" || op.type === "manage_buy_offer" || op.type === "create_passive_sell_offer") && {
      offerId: op.offer_id ?? null,
      amount: op.amount,
      price: op.price,
      buyingAsset: op.buying_asset_code || "XLM",
      sellingAsset: op.selling_asset_code || "XLM",
    }),
    ...(op.type === "create_account" && {
      account: op.account,
      startingBalance: op.starting_balance,
      funder: op.funder,
    }),
    ...(op.type === "change_trust" && {
      assetCode: op.asset_code,
      assetIssuer: op.asset_issuer,
      limit: op.limit,
    }),
    // A contract call: its row used to read just "invoke host function".
    ...(op.type === "invoke_host_function" && contractCall(op)),
  };
}

app.get("/api/v1/account/:address/history", async (req, res) => {
  try {
    const { address } = req.params;
    const h = _deps.getHorizon();
    const limit = Math.min(parseInt(req.query.limit) || 20, 100);
    const cursor = req.query.cursor || undefined;

    if (req.query.all === "1") {
      // A page of 200 is read so look-alikes can be told from the addresses
      // paid around them; the first `limit` are shown.
      let query = h.operations().forAccount(address).order("desc").limit(Math.max(limit, 200));
      if (cursor) query = query.cursor(cursor);
      const operations = await query.call();
      const shown = operations.records.slice(0, limit);
      const marks = lookalikes(operations.records, address);
      const history = shown.map((op) => withDescription(withLookalike(historyRecord(op), marks), op, address, marks));
      return res.json({
        address,
        count: history.length,
        cursor: shown.length > 0 ? shown[shown.length - 1].paging_token : null,
        history,
        hidden: { dust: 0, claimable: 0 },
      });
    }

    // Leave those out, reading further back (up to HISTORY_SCAN_PAGES pages)
    // to fill the page. The cursor is the last operation looked at, so the
    // next page picks up right after it.
    const kept = [];
    const read = []; // every operation on the pages read, for look-alikes
    const hidden = { dust: 0, claimable: 0 };
    let last = null;
    let next = cursor;
    let pages = 0;
    for (; pages < HISTORY_SCAN_PAGES && kept.length < limit; pages++) {
      let query = h.operations().forAccount(address).order("desc").limit(200);
      if (next) query = query.cursor(next);
      const page = await query.call();
      read.push(...page.records);
      for (const op of page.records) {
        last = op;
        const kind = unsolicitedKind(op, address);
        if (kind) hidden[kind]++;
        else kept.push(op);
        if (kept.length === limit) break;
      }
      if (page.records.length < 200 || !last) break; // the start of the history
      next = last.paging_token;
    }
    const marks = lookalikes(read, address);
    const history = kept.map((op) => withDescription(withLookalike(historyRecord(op), marks), op, address, marks));
    res.json({
      address,
      count: history.length,
      cursor: last ? last.paging_token : null,
      history,
      hidden,
      dustBelowXLM: DUST_XLM,
    });
  } catch (e) {
    console.error("History fetch error:", e.message);
    res.status(500).json({ error: "Failed to fetch transaction history" });
  }
});

// One transaction by its hash (lib/tx-view.js), for the page the search box
// opens when it's given a hash (#/tx/<hash>): two Horizon reads, the
// transaction and its operations (at most 100, so one page). Each operation
// is described from the point of view of the wallet that made it. A
// transaction never changes once it's in a ledger, so answers are cached.
// Spam and look-alike warnings (lib/tx-warnings.js): when it pays at most 5
// wallets, the latest 200 operations of each wallet that pays or is paid
// (up to 8 s each; a wallet Horizon doesn't have has none). Meanwhile its
// wallets' and contracts' names and tags from Stellar Expert's directory
// (lib/directory.js): names for the page, flags for the warnings.
app.get("/api/v1/tx/:hash", async (req, res) => {
  const { txView, txHash } = require("./lib/tx-view");
  const hash = txHash(req.params.hash);
  if (!hash) return res.status(400).json({ error: "Not a transaction hash: it has 64 characters, 0-9 and a-f." });
  try {
    const h = _deps.getHorizon();
    const [tx, ops] = await Promise.all([
      h.transactions().transaction(hash).call(),
      h.operations().forTransaction(hash).limit(200).call(),
    ]);
    // Its effects, for each wallet's balance changes (up to 2,000, 10 pages).
    // Without all of them the page lists the operations alone.
    let effects = null;
    try {
      const all = [];
      let page = await h.effects().forTransaction(hash).limit(200).call();
      for (let n = 1; n <= 10; n++) {
        all.push(...page.records);
        if (page.records.length < 200) { effects = all; break; }
        if (n < 10) page = await page.next();
      }
    } catch (e) {
      console.error("Transaction effects error:", e.message);
    }
    const view = txView(tx, ops.records, {
      recordOf: historyRecord,
      describeOp: (op, address) => describe(op, { address, lookalikeOf: null, dustBelowXLM: DUST_XLM }),
      effects,
    });
    const { txWarnings, historiesNeeded } = require("./lib/tx-warnings");
    const { directoryEntries } = require("./lib/directory");
    const histories = new Map();
    const timedOut = () => new Promise((_, reject) => { const t = setTimeout(() => reject(new Error("timed out")), 8000); if (t.unref) t.unref(); });
    const contracts = [...new Set(view.operations.map((o) => o.contractId).filter(Boolean))];
    const [, directory] = await Promise.all([
      Promise.all(historiesNeeded(ops.records).map(async (account) => {
        try {
          const page = await Promise.race([h.operations().forAccount(account).order("desc").limit(200).call(), timedOut()]);
          histories.set(account, page.records);
        } catch (e) {
          histories.set(account, e && e.response && e.response.status === 404 ? [] : null);
        }
      })),
      directoryEntries([...view.accounts, ...contracts]).catch(() => ({ entries: new Map(), failed: true })),
    ]);
    const checked = txWarnings({ hash, memoType: view.memoType, memo: view.memo, accounts: view.accounts, contracts }, ops.records, { dustBelowXLM: DUST_XLM, histories, directory: directory.entries });
    const names = Object.fromEntries([...directory.entries].map(([address, e]) => [address, { name: e.name, tags: e.tags }]));
    // Not cached for long when a history or the directory couldn't be read: the next look may check it.
    res.set("Cache-Control", `public, max-age=${checked.lookalikeCheck === "failed" || directory.failed ? 60 : 3600}`);
    res.json({ ...view, ...checked, names, directoryCheck: directory.failed ? "failed" : "done", dustBelowXLM: DUST_XLM });
  } catch (e) {
    if (e && e.response && e.response.status === 404) {
      return res.status(404).json({ error: "No transaction with this hash in Horizon's history (it keeps about 13 months).", notFound: true });
    }
    console.error("Transaction fetch error:", e.message);
    res.status(502).json({ error: "Couldn't read this transaction from Horizon just now. Try again in a minute." });
  }
});


// The wallet's whole history, one row per balance change
// (lib/history-export.js): as far back as Horizon keeps it, up to 10,000 rows.
// The page builds the CSV file (public/history-csv.js), for one wallet or
// all the saved ones. Up to a few hundred Horizon requests per wallet, so
// only from the site's own pages.
app.get("/api/v1/account/:address/history/export", sameOriginOnly, async (req, res) => {
  const { address } = req.params;
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(address)) {
    return res.status(400).json({ error: "Not a Stellar account address (G…)." });
  }
  const h = getHorizon();
  const page = (kind, cursor) => {
    let q = (kind === "effects" ? h.effects() : kind === "operations" ? h.operations() : h.transactions())
      .forAccount(address).order("desc").limit(historyExport.PAGE_SIZE);
    if (kind === "transactions") q = q.includeFailed(true);
    if (cursor) q = q.cursor(cursor);
    return q.call().then((r) => r.records);
  };
  try {
    // Its balances, read once the history has been: each row's balance after it.
    // The tab's dust threshold, so the file calls the same payments spam.
    const r = await historyExport.exportHistory(address, { page, account: () => h.loadAccount(address), dustBelowXLM: DUST_XLM });
    if (r.notFound) return res.status(404).json({ error: "Horizon has no history for this account." });
    if (!r.rows.length && !r.complete) {
      return res.status(502).json({ error: "Couldn't read the history from Horizon. Try again in a minute." });
    }
    res.set("Cache-Control", "no-store");
    res.json({
      address,
      complete: r.complete,
      limit: r.limit,
      from: r.from,
      to: r.to,
      startsAtCreation: r.startsAtCreation,
      missingOperations: r.missingOperations,
      // Each asset's balance before the first row; assets whose balance moved
      // while the file was being made (no running balance); and, from the
      // account's creation, assets that don't start at 0.
      openingBalances: r.openingBalances,
      balancesMoved: r.balancesMoved,
      openingCheck: r.openingCheck,
      // Arrays in the order of `columns`: a third the size of objects. The
      // file's columns, then description_rule, which the page uses and
      // leaves out of the file.
      columns: historyExport.JSON_COLUMNS,
      rows: historyExport.asArrays(r.rows),
    });
  } catch (e) {
    if (e.busy) return res.status(429).json({ error: e.message });
    console.error("History export error:", e.message);
    res.status(502).json({ error: "Couldn't read the history from Horizon. Try again in a minute." });
  }
});

// The wallet's balance of each asset at a moment: today's, counted back
// through every balance change after it (lib/history-export.js
// balancesAt). Reads the history back to that moment only, so recent ones
// are quick; Horizon keeps about 13 months. XLM, classic assets and pool
// shares: Horizon doesn't record Soroban-only tokens' transfers.
// ?at=2026-11-30T18:00:00Z (any date Date.parse reads, in the past).
app.get("/api/v1/account/:address/balances-at", sameOriginOnly, async (req, res) => {
  const { address } = req.params;
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(address)) {
    return res.status(400).json({ error: "Not a Stellar account address (G…)." });
  }
  const at = Date.parse(String(req.query.at || ""));
  if (!Number.isFinite(at)) return res.status(400).json({ error: "Give a date and time: ?at=2026-11-30T18:00:00Z" });
  if (at > Date.now()) return res.status(400).json({ error: "That moment hasn't happened yet." });
  const h = getHorizon();
  const page = (kind, cursor) => {
    let q = (kind === "effects" ? h.effects() : kind === "operations" ? h.operations() : h.transactions())
      .forAccount(address).order("desc").limit(historyExport.PAGE_SIZE);
    if (kind === "transactions") q = q.includeFailed(true);
    if (cursor) q = q.cursor(cursor);
    return q.call().then((r) => r.records);
  };
  try {
    const r = await historyExport.balancesAt(address, at, { page, account: () => h.loadAccount(address) });
    if (r.notFound) return res.status(404).json({ error: "Horizon has no history for this account." });
    res.set("Cache-Control", "no-store");
    res.json({ address, at: new Date(at).toISOString(), ...r });
  } catch (e) {
    if (e.busy) return res.status(429).json({ error: e.message });
    console.error("Balances-at error:", e.message);
    res.status(502).json({ error: "Couldn't read the history from Horizon. Try again in a minute." });
  }
});

// Claimable balances
//
// Up to 1,000 (Horizon's pages of 200); `more` says there are others. Each
// says when this wallet can claim it (`claim`, lib/claim-window.js): AQUA
// locked for ICE is listed here too, claimable only years from now.
const { claimWindow } = require("./lib/claim-window");
const CLAIMABLE_PAGE = 200;
const CLAIMABLE_MAX_PAGES = 5;
app.get("/api/v1/account/:address/claimable", async (req, res) => {
  try {
    const { address } = req.params;
    const h = _deps.getHorizon();
    const records = [];
    let more = false;
    let cursor;
    for (let page = 0; page < CLAIMABLE_MAX_PAGES; page++) {
      let q = h.claimableBalances().claimant(address).limit(CLAIMABLE_PAGE);
      if (cursor) q = q.cursor(cursor);
      const r = await q.call();
      records.push(...r.records);
      more = r.records.length === CLAIMABLE_PAGE;
      if (!more) break;
      cursor = r.records[r.records.length - 1].paging_token;
    }
    const now = Date.now() / 1000;

    const balances = records.map((cb) => ({
      id: cb.id,
      amount: cb.amount,
      asset: cb.asset === "native"
        ? { code: "XLM", issuer: null }
        : {
            code: cb.asset.split(":")[0],
            issuer: cb.asset.split(":")[1],
          },
      sponsor: cb.sponsor,
      claimants: cb.claimants.map((c) => ({
        destination: c.destination,
        predicate: c.predicate,
      })),
      claim: claimWindow(cb.claimants.find((c) => c.destination === address)?.predicate, now),
      lastModifiedLedger: cb.last_modified_ledger,
    }));

    res.json({ address, count: balances.length, more, claimableBalances: balances });
  } catch (e) {
    console.error("Claimable balance error:", e.message);
    res.status(500).json({ error: "Failed to fetch claimable balances" });
  }
});

// NFT holdings — classic Stellar assets that look like NFTs, with SEP-1/SEP-39
// metadata resolved from the issuer's stellar.toml where available.
app.get("/api/v1/account/:address/nfts", async (req, res) => {
  try {
    const { address } = req.params;
    const h = getHorizon();
    const account = await h.loadAccount(address);

    const nfts = await resolveNfts(h, account.balances);
    res.json({
      address,
      count: nfts.length,
      nfts,
      // Surface the threshold so a future UI toggle can show "maybe" entries
      confidenceCutoff: 0.35,
    });
  } catch (e) {
    console.error("NFT fetch error:", e.message);
    res.status(500).json({ error: "Failed to fetch NFTs" });
  }
});

// Soroban contract NFTs (SEP-50, including Meridian Pay collections).
// Proxies SDF's official Freighter backend rather than reimplementing Soroban
// RPC token enumeration. See lib/collectibles-resolver.js for the full
// rationale and source-code references.
app.get("/api/v1/account/:address/collectibles", async (req, res) => {
  try {
    const { address } = req.params;
    const result = await resolveSorobanCollectibles(address);
    res.json({ address, ...result });
  } catch (e) {
    console.error("Collectibles fetch error:", e.message);
    res.status(502).json({ error: "Failed to fetch collectibles", detail: e.message });
  }
});

// Live price ticker — feeds the marquee banner. 30s server-side cache.
app.get("/api/v1/prices/ticker", async (_req, res) => {
  try {
    // The same prices the portfolio uses, so the banner can't disagree with it.
    const result = await getTickerPrices({
      getXLMPrice,
      priceClassic: (code, issuer) =>
        pricingEngine.priceClassicAsset({ priceViaSDEX: getAssetPriceViaSDEX }, code, issuer),
    });
    res.json(result);
  } catch (e) {
    console.error("Ticker prices fetch error:", e.message);
    res.status(502).json({ error: "Failed to fetch prices", detail: e.message });
  }
});

// Liquidity pool details
app.get("/api/v1/pool/:poolId", async (req, res) => {
  try {
    const pool = await horizon.liquidityPools().liquidityPoolId(req.params.poolId).call();
    const xlmPrice = await getXLMPrice();

    const reserves = pool.reserves.map((r) => ({
      asset: r.asset === "native"
        ? { code: "XLM", issuer: null }
        : { code: r.asset.split(":")[0], issuer: r.asset.split(":")[1] },
      amount: r.amount,
    }));

    res.json({
      id: pool.id,
      fee: pool.fee_bp,
      totalShares: pool.total_shares,
      totalTrustlines: pool.total_trustlines,
      reserves,
    });
  } catch (e) {
    console.error("Pool fetch error:", e.message);
    res.status(500).json({ error: "Failed to fetch pool data" });
  }
});

// Asset search
app.get("/api/v1/assets/search", async (req, res) => {
  try {
    const q = req.query.q;
    if (!q) return res.status(400).json({ error: "Query parameter 'q' is required" });

    const assets = await horizon.assets().forCode(q).limit(20).call();

    const results = assets.records.map((a) => ({
      code: a.asset_code,
      issuer: a.asset_issuer,
      type: a.asset_type,
      accounts: a.accounts,
      balances: a.balances,
      flags: a.flags,
    }));

    res.json({ query: q, count: results.length, assets: results });
  } catch (e) {
    console.error("Asset search error:", e.message);
    res.status(500).json({ error: "Failed to search assets" });
  }
});

// DeFi positions (dedicated endpoint)
app.get("/api/v1/account/:address/defi", async (req, res) => {
  try {
    const { address } = req.params;
    const allPositions = [];
    const xlmPrice = await getXLMPrice();

    for (const adapter of PROTOCOL_ADAPTERS) {
      if (!adapter.isConfigured()) continue;
      try {
        const positions = await adapter.getPositions(address, { xlmPrice });
        allPositions.push(...positions);
      } catch (e) {
        console.error(`${adapter.name} error:`, e.message);
      }
    }

    res.json({
      address,
      count: allPositions.length,
      protocols: PROTOCOL_ADAPTERS.filter((a) => a.isConfigured()).map((a) => ({
        id: a.protocolId,
        name: a.name,
        type: a.type,
      })),
      positions: allPositions,
    });
  } catch (e) {
    console.error("DeFi positions error:", e.message);
    res.status(500).json({ error: "Failed to fetch DeFi positions" });
  }
});

// Soroban token balance for a specific contract
app.get("/api/v1/account/:address/soroban/:contractId", async (req, res) => {
  try {
    const { address, contractId } = req.params;
    const token = await resolveCustomToken(contractId, address);
    if (!token) {
      return res.json({ address, contractId, balance: "0", found: false });
    }
    res.json({ address, contractId, found: true, ...token });
  } catch (e) {
    console.error("Soroban token error:", e.message);
    res.status(500).json({ error: "Failed to query Soroban token" });
  }
});

// Soroban token registry
app.get("/api/v1/soroban/registry", (req, res) => {
  res.json({
    tokens: getRegistry(),
    protocols: PROTOCOL_ADAPTERS.map((a) => ({
      id: a.protocolId,
      name: a.name,
      type: a.type,
      configured: a.isConfigured(),
    })),
  });
});

// ── Portfolio History API ─────────────────────────────────────────────────────

// Get portfolio value history (chart data)
app.get("/api/v1/account/:address/portfolio-history", (req, res) => {
  try {
    const { address } = req.params;
    const range = req.query.range || "30d";

    const validRanges = ["24h", "7d", "30d", "90d", "1y", "all"];
    if (!validRanges.includes(range)) {
      return res.status(400).json({ error: `Invalid range. Use: ${validRanges.join(", ")}` });
    }

    const snapshots = historyDb.getHistory(address, "mainnet", range);
    const latest = historyDb.getLatestSnapshot(address, "mainnet");

    // Calculate change stats
    let changeUSD = 0;
    let changePercent = 0;
    if (snapshots.length >= 2) {
      const first = snapshots[0].total_value_usd;
      const last = snapshots[snapshots.length - 1].total_value_usd;
      changeUSD = last - first;
      changePercent = first > 0 ? ((last - first) / first) * 100 : 0;
    }

    res.json({
      address,
      network: "mainnet",
      range,
      dataPoints: snapshots.length,
      change: {
        usd: changeUSD,
        percent: changePercent,
      },
      latest: latest || null,
      snapshots: snapshots.map((s) => ({
        timestamp: s.snapshot_at,
        totalValueUSD: s.total_value_usd,
        xlmBalance: s.xlm_balance,
        xlmPriceUSD: s.xlm_price_usd,
        tokenCount: s.token_count,
        defiPositionCount: s.defi_position_count,
      })),
    });
  } catch (e) {
    console.error("Portfolio history error:", e.message);
    res.status(500).json({ error: "Failed to fetch portfolio history" });
  }
});

// Get token-specific price/balance history
app.get("/api/v1/account/:address/token-history/:assetCode", (req, res) => {
  try {
    const { address, assetCode } = req.params;
    const range = req.query.range || "30d";

    const history = historyDb.getTokenHistory(address, "mainnet", assetCode, range);

    res.json({
      address,
      network: "mainnet",
      assetCode,
      range,
      dataPoints: history.length,
      history: history.map((h) => ({
        timestamp: h.snapshot_at,
        balance: h.balance,
        valueUSD: h.value_usd,
        priceUSD: h.price_usd,
      })),
    });
  } catch (e) {
    console.error("Token history error:", e.message);
    res.status(500).json({ error: "Failed to fetch token history" });
  }
});// Get snapshot closest to a specific date/time
app.get("/api/v1/account/:address/snapshot-at", (req, res) => {
  try {
    const { address } = req.params;
    const { date } = req.query; // ISO string, e.g. "2026-05-10T14:00:00"

    if (!date) {
      return res.status(400).json({ error: "Missing ?date= parameter (ISO timestamp)" });
    }

    const snapshot = historyDb.getSnapshotAtDate(address, date, "mainnet");

    if (!snapshot) {
      return res.json({
        address,
        requestedDate: date,
        found: false,
        message: "No snapshots found for this wallet. Snapshots are recorded after you add the wallet.",
      });
    }

    res.json({
      address,
      requestedDate: date,
      found: true,
      snapshotDate: snapshot.snapshot_at,
      totalValueUSD: snapshot.total_value_usd,
      xlmBalance: snapshot.xlm_balance,
      xlmPriceUSD: snapshot.xlm_price_usd,
      tokenCount: snapshot.token_count,
      defiPositionCount: snapshot.defi_position_count,
      tokens: snapshot.tokens.map((t) => ({
        asset: t.asset_code,
        issuer: t.asset_issuer,
        contractId: t.contract_id,
        balance: t.balance,
        valueUSD: t.value_usd,
        priceUSD: t.price_usd,
      })),
      // { protocol, name, legs: [{ amount, asset, side }], valueUSD, stale },
      // largest first. Empty for snapshots taken before these were kept.
      defiPositions: snapshot.defiPositions,
    });
  } catch (e) {
    console.error("Snapshot-at error:", e.message);
    res.status(500).json({ error: "Failed to fetch snapshot" });
  }
});

// Enable/disable tracking for a wallet
// REMOVED: POST and DELETE /api/v1/account/:address/track.
//
// Neither had any caller — the SPA uses /api/v1/wallets for both operations
// (public/index.html). The POST accepted an arbitrary `label` and an
// unvalidated `tier` for an arbitrary, unvalidated address, so it was a second
// door to both the stored-XSS label write and the premium-tier bump. The DELETE
// silently stopped snapshot accumulation for anyone else's wallet.

// History DB stats
app.get("/api/v1/history/stats", (req, res) => {
  try {
    const stats = historyDb.getStats();
    res.json(stats);
  } catch (e) {
    console.error("History stats error:", e.message);
    res.status(500).json({ error: "Failed to fetch history stats" });
  }
});

// ── RWA Catalog Stats ────────────────────────────────────────────────────────
// Computes live market caps from Horizon for classic assets in the RWA
// catalog, and overlays hand-curated yield values from lib/rwa-yields.json.
// Frontend calls this once on RWA tab render. Soroban tokens have null market
// cap (would require Soroban contract introspection — future work).

const fs = require("fs");
const RWA_CATALOG_PATH = path.join(__dirname, "public", "rwa-catalog.json");
const RWA_YIELDS_PATH = path.join(__dirname, "lib", "rwa-yields.json");
const RWA_STATS_TTL = 5 * 60_000; // 5 min; Horizon supply moves slowly
// An answer in which a classic asset's supply or price couldn't be read is
// kept for 30 s, not 5 min, so the next visit asks again. CoinGecko's free
// tier rate-limits the server's shared IP, often for minutes after a
// restart: on 2026-12-01 EURCV had no market cap on the tab for over 10
// minutes after a deploy (and BENJI fell back to June's curated $822M on
// 2026-11-05), each miss then held for the full 5 minutes.
const RWA_STATS_MISS_TTL = 30_000;
let rwaStatsCache = { ts: 0, payload: null, ttl: RWA_STATS_TTL };

// The USD value of one unit of an asset's peg (catalog "peg"), or null.
// Used only when the asset's market price can't be had (see the route).
function rwaPegUsd(peg) {
  if (peg === "USD") return 1;
  if (peg === "EUR") return rwaYieldFetcher.getStatus().prices.eurUsd || null;
  return null;
}

// SOFR is published by the NY Fed once per business day, so caching for
// 1 hour is plenty. Used to compute YLDS yield (SOFR - 35 bps per Figure).
// getSofrRate() returns today's overnight SOFR; getSofr30Avg() returns the
// 30-day compounded average (SOFR Averages Index) — a stable window-based
// figure for our 30d yield column.
const SOFR_TTL = 60 * 60_000;
let sofrCache = { ts: 0, rate: null, asOf: null };
let sofr30Cache = { ts: 0, rate: null, asOf: null };

async function getSofrRate() {
  if (sofrCache.rate != null && Date.now() - sofrCache.ts < SOFR_TTL) {
    return { rate: sofrCache.rate, asOf: sofrCache.asOf };
  }
  try {
    const res = await fetch("https://markets.newyorkfed.org/api/rates/secured/sofr/last/1.json");
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    const rec = (data?.refRates || [])[0];
    if (!rec || typeof rec.percentRate !== "number") throw new Error("no SOFR record");
    sofrCache = { ts: Date.now(), rate: rec.percentRate, asOf: rec.effectiveDate };
    return { rate: rec.percentRate, asOf: rec.effectiveDate };
  } catch (e) {
    console.warn("SOFR fetch failed:", e.message);
    return sofrCache.rate != null
      ? { rate: sofrCache.rate, asOf: sofrCache.asOf } // stale ok
      : null;
  }
}

async function getSofr30Avg() {
  if (sofr30Cache.rate != null && Date.now() - sofr30Cache.ts < SOFR_TTL) {
    return { rate: sofr30Cache.rate, asOf: sofr30Cache.asOf };
  }
  try {
    const res = await fetch("https://markets.newyorkfed.org/api/rates/secured/sofrai/last/1.json");
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    const rec = (data?.refRates || [])[0];
    if (!rec || typeof rec.average30day !== "number") throw new Error("no SOFR30 record");
    sofr30Cache = { ts: Date.now(), rate: rec.average30day, asOf: rec.effectiveDate };
    return { rate: rec.average30day, asOf: rec.effectiveDate };
  } catch (e) {
    console.warn("SOFR30 fetch failed:", e.message);
    return sofr30Cache.rate != null
      ? { rate: sofr30Cache.rate, asOf: sofr30Cache.asOf }
      : null;
  }
}

function rwaSlugServer(a) {
  const id = (a.issuer || a.contractId || "").toLowerCase().slice(0, 6);
  return `${(a.code || "").toLowerCase()}-${id}`;
}

function formatBigUSD(n) {
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `$${(n / 1e3).toFixed(1)}K`;
  return `$${n.toFixed(0)}`;
}

async function fetchClassicMarketCap(code, issuer, xlmPrice) {
  // Horizon /assets returns total issued amount for the asset.
  try {
    const url = `${HORIZON_URL}/assets?asset_code=${encodeURIComponent(code)}&asset_issuer=${encodeURIComponent(issuer)}`;
    const res = await fetch(url);
    if (!res.ok) {
      console.warn(`RWA market cap: Horizon ${res.status} for ${code}`);
      return null;
    }
    const data = await res.json();
    const records = data?._embedded?.records || [];
    if (records.length === 0) return null;
    // Every unit issued, wherever it sits: trustlines (authorized or not),
    // claimable balances, AMM pools and Soroban contracts.
    const supply = classicSupply(records[0]);
    if (!Number.isFinite(supply) || supply <= 0) return null;
    const price = await pricingEngine.priceClassicAsset(
      { priceViaSDEX: getAssetPriceViaSDEX },
      code,
      issuer
    );
    if (!price || !price.usd) return { supply, marketCapUSD: null };
    return { supply, marketCapUSD: supply * price.usd, price };
  } catch (e) {
    console.warn(`RWA market cap fetch failed for ${code}/${issuer}:`, e.message);
    return null;
  }
}

// ── DeFi Explorer (top-level DeFi tab: protocol & pool directory) ──────────
// Serves the background-refreshed cache instantly; never fetches on the
// request path. First boot may return protocols with loading:true until the
// initial refresh cycle completes (~2 min; Soroswap is the long pole).
app.get("/api/v1/defi-explorer", (req, res) => {
  res.set("Cache-Control", "public, max-age=60");
  res.json(defiExplorer.getSnapshot({ full: req.query.full === "1" }));
});

// FX efficiency ladders (EURC / CETES / TESOURO): executable Horizon path
// quotes at $1..$1M, refreshed in the background every 2 min. ?fresh=1
// forces a live requote (used by the FX tab's Refresh button).
app.get("/api/v1/fx-efficiency", async (req, res) => {
  try {
    if (req.query.fresh === "1") await fxEfficiency.refreshAll();
    res.set("Cache-Control", "no-store");
    res.json(fxEfficiency.getSnapshot());
  } catch (e) {
    res.status(500).json({ error: "FX efficiency unavailable" });
  }
});

// Per-protocol detail: every pool, no TVL threshold (drill-down pages).
// The frontend's #/defi/{id} route depends on this; without it every
// protocol detail page 404s.
app.get("/api/v1/defi-explorer/:id", (req, res) => {
  const detail = defiExplorer.getProtocolDetail(req.params.id);
  if (!detail) return res.status(404).json({ error: "unknown protocol" });
  res.set("Cache-Control", "public, max-age=60");
  res.json(detail);
});

app.get("/api/v1/rwa-stats", async (req, res) => {
  // Match the server-side TTL so downstream callers can cache too.
  if (rwaStatsCache.payload && Date.now() - rwaStatsCache.ts < rwaStatsCache.ttl) {
    res.set("Cache-Control", `public, max-age=${rwaStatsCache.ttl / 1000}`);
    return res.json(rwaStatsCache.payload);
  }
  try {
    const catalog = JSON.parse(fs.readFileSync(RWA_CATALOG_PATH, "utf8"));
    const yieldsFile = JSON.parse(fs.readFileSync(RWA_YIELDS_PATH, "utf8"));
    const curated = yieldsFile.stats || {};
    const xlmPrice = await getXLMPrice();
    // The classic assets below are priced one at a time; without one batched
    // CoinGecko call first, each asks CoinGecko on its own, and the burst is
    // rate-limited (BENJI, WTGX and the WisdomTree Gold Token came back
    // unpriced, so with no market cap).
    await pricingEngine.primeKnownPrices();

    const stats = {};
    let missed = false; // a classic asset's supply or market price couldn't be read
    for (const cat of (catalog.categories || [])) {
      for (const a of (cat.assets || [])) {
        const slug = rwaSlugServer(a);
        // Each figure keeps its own date. asOf is the yields' date: the page
        // shows it under the yields. marketCapAsOf is the market cap's
        // (Stellar TVL). A live market cap used to set asOf to today, so a
        // curated yield from June (BENJI's 3.49%) showed "as of" today.
        const entry = {
          yield7d: null,
          yield30d: null,
          marketCap: null,
          supplyTokens: null,
          asOf: null,
          marketCapAsOf: null,
          source: null,
        };
        // Layer 1: curated values
        const c = curated[slug];
        if (c) {
          entry.yield7d = c.yield7d || null;
          entry.yield30d = c.yield30d || null;
          entry.marketCap = c.marketCap || null;
          entry.source = c.source || null;
          if (entry.yield7d || entry.yield30d) entry.asOf = c.asOf || null;
          if (entry.marketCap) entry.marketCapAsOf = c.asOf || null;
        }
        // Layer 1.5: live issuer-API yield + Stellar TVL (rwa-yield-fetcher)
        // overrides curated values. tvl and yield7d may come from the same or
        // different fetchers; both share the fetcher's asOf.
        const fresh = rwaYieldFetcher.getFreshYield(slug);
        if (fresh) {
          if (fresh.yield7d) {
            entry.yield7d = fresh.yield7d;
            entry.source = fresh.source || entry.source;
            // Optional: some fetchers (e.g. Babylon → xSolvBTC) attach a
            // reference URL so the UI can render a clickable footnote.
            if (fresh.sourceUrl) entry.sourceUrl = fresh.sourceUrl;
          }
          if (fresh.yield30d) {
            entry.yield30d = fresh.yield30d;
          }
          if (fresh.yield7d || fresh.yield30d) entry.asOf = fresh.asOf || null;
          if (fresh.tvl) {
            entry.marketCap = fresh.tvl;
            entry.supplyTokens = fresh.supplyTokens ?? entry.supplyTokens;
            entry.tvlSource = fresh.tvlSource || null;
            entry.marketCapAsOf = fresh.asOf || null;
            // A combined row (Tradable's direct deals) lists what it sums.
            if (Array.isArray(fresh.deals)) entry.deals = fresh.deals;
          }
        }
        // Layer 2: live Horizon market cap (classic assets only) — overrides curated
        // A Stellar Asset Contract (USDC, PYUSD, EURCV) is its classic asset:
        // the catalog lists it by contractId, with the asset's classicIssuer.
        const classicIssuer = a.issuer || a.classicIssuer;
        if (classicIssuer && a.code && !a.faceValue) {
          const live = await fetchClassicMarketCap(a.code, classicIssuer, xlmPrice);
          if (!live || !live.marketCapUSD) missed = true;
          // No market price just now (CoinGecko rate-limited, say): an asset
          // whose value is its peg by design (a stablecoin, a $1-a-share
          // money fund) is valued at its peg, and says so, as EURAU always
          // is. Any other keeps whatever the layers above gave it.
          const pegUsd = live && !live.marketCapUSD ? rwaPegUsd(a.peg) : null;
          if (live) {
            entry.supplyTokens = live.supply;
            if (live.marketCapUSD || pegUsd) {
              entry.marketCap = formatBigUSD(live.marketCapUSD || live.supply * pegUsd);
              entry.source = entry.source ? `${entry.source} + Horizon` : "Horizon";
              entry.tvlSource = live.marketCapUSD
                ? "Horizon (supply × price)"
                : `Horizon (supply × ${a.peg === "USD" ? "$1" : `${a.peg}/USD`}: no market price just now)`;
              entry.marketCapAsOf = new Date().toISOString().slice(0, 10);
            }
          }
        }
        // Layer 2b: a bond with no market price whose issuer still holds much
        // of the issue (NYALA's SPX, DN): face value of the units investors
        // hold, never every unit issued (lib/face-value.js).
        if (a.faceValue && a.issuer && a.code) {
          const { placedAtFaceValue } = require("./lib/face-value");
          const placed = await placedAtFaceValue(a, { horizonUrl: HORIZON_URL, fxUsd: rwaPegUsd(a.faceValue.currency) });
          if (!placed) missed = true;
          else {
            entry.supplyTokens = placed.units;
            entry.marketCap = formatBigUSD(placed.usd);
            entry.tvlSource = placed.source;
            entry.marketCapAsOf = new Date().toISOString().slice(0, 10);
          }
        }
        // Layer 3: per-asset live yield overrides.
        // YLDS pays SOFR - 35 bps (per ylds.com); rwa.xyz doesn't track it
        // because yield accrues via daily distributions, not token price.
        // We use today's overnight SOFR for the 7d column and the NY Fed's
        // 30-day-average SOFR (SOFR Averages Index) for the 30d column.
        if (a.code === "YLDS") {
          const [sofr, sofr30] = await Promise.all([getSofrRate(), getSofr30Avg()]);
          if (sofr) {
            const yieldPct = sofr.rate - 0.35;
            entry.yield7d = `${yieldPct.toFixed(2)}%`;
            entry.asOf = sofr.asOf;
            entry.source = `NY Fed SOFR ${sofr.rate.toFixed(2)}% − 35 bps`;
          }
          if (sofr30) {
            const yield30Pct = sofr30.rate - 0.35;
            entry.yield30d = `${yield30Pct.toFixed(2)}%`;
          }
        }
        stats[slug] = entry;
      }
    }

    const payload = { stats, asOf: new Date().toISOString() };
    const ttl = missed ? RWA_STATS_MISS_TTL : RWA_STATS_TTL;
    rwaStatsCache = { ts: Date.now(), payload, ttl };
    res.set("Cache-Control", `public, max-age=${ttl / 1000}`);
    res.json(payload);
  } catch (e) {
    console.error("RWA stats error:", e);
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/v1/rwa-stats/fetcher-status", (_req, res) => {
  res.json(rwaYieldFetcher.getStatus());
});

// ── Multi-Wallet Portfolio API ───────────────────────────────────────────────

// List tracked wallets. DEPRECATED — the server-side table was originally
// a globally-shared list, which meant one user's tracked wallets showed up
// in every other visitor's "My Portfolio" view. That's a privacy leak: a
// friend visiting stellarscope.xyz for the first time could see anyone
// else's connected wallet.
//
// Wallet lists are now per-browser (localStorage in the SPA). The server
// still receives POSTs so scheduled snapshots continue to work, but this
// endpoint returns an empty list — nothing to leak.
app.get("/api/v1/wallets", (req, res) => {
  res.json({ count: 0, wallets: [] });
});

// Add a wallet to the portfolio. Response only echoes the wallet that was
// added — NOT the full tracked_wallets list (that used to leak everyone's
// tracked wallets to any caller who POSTed).
app.post("/api/v1/wallets", sameOriginOnly, (req, res) => {
  try {
    // `tier` is deliberately NOT read from the body. No client ever sent one,
    // and trackWallet did not validate it — so this route was a way to write an
    // arbitrary tier string, or "premium", onto any address.
    const { address, label, saver } = req.body || {};
    if (!validAddress(address)) {
      return res.status(400).json({ error: "Invalid Stellar address" });
    }
    // saver: the browser's random id, so that only it can remove what it
    // saved (DELETE below). Optional: without one the wallet is tracked
    // with no owner, as before.
    if (saver != null && !historyDb.SAVER_RE.test(String(saver))) {
      return res.status(400).json({ error: "Invalid saver id" });
    }
    historyDb.saveWallet(address, saver ?? null, label ?? null);
    res.json({ success: true, address });
  } catch (e) {
    console.error("Add wallet error:", e.message);
    res.status(500).json({ error: "Failed to add wallet" });
  }
});

// There's no route to change a saved wallet's label. PATCH
// /api/v1/wallets/:address wrote any label onto any address, unauthenticated;
// nothing reads the column back (see POST /api/v1/portfolio) and the page
// never called it.

// Remove a wallet from a browser's portfolio. Only the saver that saved it
// can, and the wallet stays tracked while another browser has it saved. It
// used to untrack the address for everyone, for any caller: one visitor's
// "remove" (or a script) stopped the snapshots every other visitor of that
// wallet had asked for. Same as POST: the response echoes only this wallet.
app.delete("/api/v1/wallets/:address", sameOriginOnly, (req, res) => {
  try {
    const { address } = req.params;
    if (!validAddress(address)) {
      return res.status(400).json({ error: "Invalid Stellar address" });
    }
    const saver = (req.body || {}).saver;
    if (!historyDb.SAVER_RE.test(String(saver || ""))) {
      return res.status(400).json({ error: "A saver id is required" });
    }
    const { removed } = historyDb.unsaveWallet(address, saver);
    res.json({ success: true, address, removed });
  } catch (e) {
    console.error("Remove wallet error:", e.message);
    res.status(500).json({ error: "Failed to remove wallet" });
  }
});

// Aggregated multi-wallet portfolio
// Gated: browsers send an Origin header on every POST, same-origin included,
// so unlike the Referer-dependent GET routes this does not break for users with
// referrer-stripping extensions.
app.post("/api/v1/portfolio", sameOriginOnly, async (req, res) => {
  try {
    const { addresses } = req.body || {};

    // Callers must supply addresses. Previously we defaulted to the global
    // tracked_wallets list when addresses were empty — that leaked every
    // tracked wallet's balances to any caller.
    const requested = Array.isArray(addresses) ? addresses : [];

    // One wrong address, or one wallet over the limit, used to fail the whole
    // request (400), and the page had no other copy of the list: My Portfolio
    // showed only "Failed to load portfolio", with no wallet to remove, until
    // the browser's site data was cleared. Each is now a wallet with an error
    // (no Horizon request, nothing loaded), and the rest load. Still at most
    // MAX_ADDRESSES_PER_REQUEST loaded; an address listed twice counts once.
    const walletAddresses = [];
    const refused = [];
    for (const a of requested) {
      if (!validAddress(a)) {
        refused.push({ address: String(a).slice(0, 100), error: "Not a valid Stellar address" });
      } else if (walletAddresses.includes(a)) {
        continue;
      } else if (walletAddresses.length >= MAX_ADDRESSES_PER_REQUEST) {
        refused.push({ address: a, error: `Not loaded: My Portfolio loads ${MAX_ADDRESSES_PER_REQUEST} wallets at most` });
      } else {
        walletAddresses.push(a);
      }
    }

    if (walletAddresses.length === 0 && refused.length === 0) {
      return res.json({
        network: "mainnet",
        walletCount: 0,
        totalValueUSD: 0,
        wallets: [],
        aggregatedBalances: [],
      });
    }

    const h = _deps.getHorizon();
    const xlmPrice = await _deps.getXLMPrice();
    // Warm the CG cache in one batched call before per-asset pricing (see
    // the same call in GET /account).
    await _deps.primeKnownPrices();

    const walletResults = refused.map((r) => ({
      ...r, totalValueUSD: 0, balanceCount: 0, balances: [], defiPositions: [], defiByPool: [],
    }));
    let grandTotalUSD = 0;

    // Aggregate balances across wallets by asset key
    const assetAgg = new Map(); // key → { code, issuer, totalBalance, totalValueUSD, price }

    // Wallets load in parallel — each is independent (Horizon account +
    // pricing + DeFi adapters). Shared aggregation (assetAgg, grand total)
    // is safe: mutations happen in synchronous blocks between awaits.
    await Promise.all(walletAddresses.map(async (address) => {
      try {
        const account = await h.loadAccount(address);
        const balances = [];
        let walletTotalUSD = 0;
        const trustlinePrices = await priceTrustlines(account.balances);

        for (const bal of account.balances) {
          const amount = parseFloat(bal.balance);

          if (bal.asset_type === "native") {
            const valueUSD = amount * xlmPrice.usd;
            walletTotalUSD += valueUSD;
            balances.push({
              type: "native",
              asset: { code: "XLM", issuer: null },
              balance: bal.balance,
              valueUSD,
              price: xlmPrice,
            });

            const key = "XLM:native";
            const existing = assetAgg.get(key) || { code: "XLM", issuer: null, totalBalance: 0, totalValueUSD: 0, price: xlmPrice, wallets: [] };
            existing.totalBalance += amount;
            existing.totalValueUSD += valueUSD;
            existing.wallets.push({ address, balance: amount, valueUSD });
            assetAgg.set(key, existing);
          } else if (bal.asset_type !== "liquidity_pool_shares") {
            // Skip empty trustlines (drained tokens like USDx).
            if (amount === 0) continue;

            const code = bal.asset_code;
            const issuer = bal.asset_issuer;
            let price = null;
            let valueUSD = 0;

            price = trustlinePrices.get(`${code}:${issuer}`) ?? null;
            if (price) valueUSD = amount * price.usd;

            walletTotalUSD += valueUSD;
            balances.push({
              type: "token",
              asset: { code, issuer },
              balance: bal.balance,
              valueUSD,
              price,
            });

            const key = `${code}:${issuer}`;
            const existing = assetAgg.get(key) || { code, issuer, totalBalance: 0, totalValueUSD: 0, price, wallets: [] };
            existing.totalBalance += amount;
            existing.totalValueUSD += valueUSD;
            if (price) existing.price = price;
            existing.wallets.push({ address, balance: amount, valueUSD });
            assetAgg.set(key, existing);
          }
        }

        // Soroban-held tokens (SolvBTC, deRWA funds, …). This path valued
        // CLASSIC balances only, so a wallet's Soroban holdings silently
        // vanished from the connect-time total while the single-address
        // lookup included them — the two views never agreed.
        try {
          const registered = await _deps.resolveSorobanTokens(address);
          const discovered = await dedupSACsAgainstClassicBalances(
            await _deps.discoverSorobanTokens(address),
            balances
          );
          const seenContracts = new Set();
          for (const st of [...registered, ...discovered]) {
            const cid = st.asset && st.asset.contractId;
            if (cid) {
              if (seenContracts.has(cid)) continue; // registry/discovery overlap
              seenContracts.add(cid);
            }
            walletTotalUSD += st.valueUSD || 0;
            balances.push(st);

            const key = `${st.asset.code}:${cid || "soroban"}`;
            const amount = parseFloat(st.balance) || 0;
            const existing = assetAgg.get(key) || {
              code: st.asset.code, issuer: cid || null,
              totalBalance: 0, totalValueUSD: 0, price: st.price || null, wallets: [],
            };
            existing.totalBalance += amount;
            existing.totalValueUSD += st.valueUSD || 0;
            if (st.price) existing.price = st.price;
            existing.wallets.push({ address, balance: amount, valueUSD: st.valueUSD || 0 });
            assetAgg.set(key, existing);
          }
        } catch (e) {
          console.error(`Soroban token inclusion failed for ${address}:`, e.message);
        }

        // DeFi positions — all protocol adapters in parallel with timeouts
        const { defiPositions, defiByPool, totalUSD: defiTotalUSD, degraded: defiDegraded } =
          await _deps.collectDefiPositions(address, xlmPrice);
        walletTotalUSD += defiTotalUSD;

        grandTotalUSD += walletTotalUSD;

        // NOTE: the label is deliberately NOT read back from tracked_wallets.
        //
        // That table is global and was writable by anyone for any address
        // (PATCH /api/v1/wallets/:address), and this was the ONLY place in the
        // codebase that read the column back out — so it handed one visitor's
        // label to every other visitor who happened to query the same address,
        // and the SPA rendered it raw into innerHTML at six call sites.
        //
        // Wallet lists are browser-local (localStorage, WALLETLIST_KEY), and the
        // SPA already has its own label for every wallet it asked about. It
        // merges that in by address; the server's copy was redundant as well as
        // dangerous.
        walletResults.push({
          address,
          label: null,
          totalValueUSD: walletTotalUSD,
          balanceCount: balances.length,
          balances,
          defiPositions,
          defiByPool,
          // Protocols that failed with no recent fallback this request —
          // lets the UI say "K2 temporarily unavailable" instead of
          // silently showing a smaller net worth.
          defiDegraded,
        });

        // Auto-snapshot — for wallets that are ALREADY tracked, at most once
        // every five minutes.
        //
        // Two bugs lived here. First, snapshot_at is stored as SQLite
        // datetime('now') ("2026-09-04 17:30:00") and was string-compared
        // against an ISO timestamp ("2026-09-04T17:25:00.000Z"); at index 10
        // ' ' < 'T', so "older than five minutes" was ALWAYS true and every
        // request wrote a row. Second, recordSnapshot unconditionally called
        // trackWallet, so an anonymous caller permanently enrolled arbitrary
        // addresses into the hourly scheduler — and because upsertWallet forced
        // tracking_enabled = 1, it also resurrected wallets a user had removed.
        //
        // This is a read path. It records history for wallets someone has
        // deliberately added and enrols nothing.
        try {
          // Not when a protocol could not be read: its positions are missing
          // from walletTotalUSD, and the snapshot would record the wallet as
          // worth that much less. The scheduler records it later.
          if (historyDb.isTracked(address) && defiDegraded.length === 0) {
            const latest = historyDb.getLatestSnapshot(address, "mainnet");
            const lastMs = latest ? Date.parse(latest.snapshot_at.replace(" ", "T") + "Z") : 0;
            if (!Number.isFinite(lastMs) || lastMs < Date.now() - 5 * 60 * 1000) {
              historyDb.recordSnapshot({
                address,
                network: "mainnet",
                totalValueUSD: walletTotalUSD,
                xlmPrice,
                balanceCount: balances.length,
                balances,
                defiPositions,
              }, "mainnet");
            }
          }
        } catch (e) {}
      } catch (e) {
        walletResults.push({
          address,
          error: e.response?.status === 404 ? "Account not found" : e.message,
          totalValueUSD: 0,
          balances: [],
          defiPositions: [],
          defiByPool: [],
        });
      }
    }));

    // Sort aggregated balances by value
    const aggregatedBalances = Array.from(assetAgg.values())
      .sort((a, b) => b.totalValueUSD - a.totalValueUSD);

    res.json({
      network: "mainnet",
      walletCount: walletResults.length,
      totalValueUSD: grandTotalUSD,
      xlmPrice,
      wallets: walletResults.sort((a, b) => b.totalValueUSD - a.totalValueUSD),
      aggregatedBalances,
      lastUpdated: new Date().toISOString(),
    });
  } catch (e) {
    console.error("Portfolio aggregation error:", e.message);
    res.status(500).json({ error: "Failed to aggregate portfolio" });
  }
});

// Aggregated portfolio history across all wallets
app.post("/api/v1/portfolio/history", sameOriginOnly, (req, res) => {
  try {
    const { addresses } = req.body || {};
    const range = req.query.range || "30d";

    // Callers must supply addresses. Previously we defaulted to the global
    // tracked_wallets list when addresses were empty — a privacy leak.
    const walletAddresses = Array.isArray(addresses) ? addresses : [];

    if (walletAddresses.some((a) => !validAddress(a))) {
      return res.status(400).json({ error: "Invalid Stellar address in addresses[]" });
    }
    if (walletAddresses.length > MAX_ADDRESSES_PER_REQUEST) {
      return res.status(400).json({
        error: `Too many addresses — ${MAX_ADDRESSES_PER_REQUEST} maximum per request`,
      });
    }

    // Get history for each wallet and merge by timestamp
    const timeMap = new Map(); // timestamp → { totalValueUSD, perWallet }

    for (const address of walletAddresses) {
      const snapshots = historyDb.getHistory(address, "mainnet", range);
      for (const snap of snapshots) {
        const ts = snap.snapshot_at;
        const existing = timeMap.get(ts) || { totalValueUSD: 0, walletCount: 0 };
        existing.totalValueUSD += snap.total_value_usd;
        existing.walletCount++;
        timeMap.set(ts, existing);
      }
    }

    // Sort by time and return
    const snapshots = Array.from(timeMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([ts, data]) => ({
        timestamp: ts,
        totalValueUSD: data.totalValueUSD,
        walletCount: data.walletCount,
      }));

    let changeUSD = 0;
    let changePercent = 0;
    if (snapshots.length >= 2) {
      const first = snapshots[0].totalValueUSD;
      const last = snapshots[snapshots.length - 1].totalValueUSD;
      changeUSD = last - first;
      changePercent = first > 0 ? ((last - first) / first) * 100 : 0;
    }

    res.json({
      network: "mainnet",
      range,
      walletCount: walletAddresses.length,
      dataPoints: snapshots.length,
      change: { usd: changeUSD, percent: changePercent },
      snapshots,
    });
  } catch (e) {
    console.error("Portfolio history error:", e.message);
    res.status(500).json({ error: "Failed to fetch portfolio history" });
  }
});

// REMOVED: POST /api/v1/account/:address/tier.
//
// It had no authentication of any kind and no same-origin gate, so anyone could
// move any tracked address to the 5-minute snapshot cadence. It gated a
// "premium feature" that does not exist — there is no billing, no entitlement
// and no account system. historyDb.setTier remains exported for whenever one
// arrives, with a real authorization check in front of it.

// Scheduler stats
app.get("/api/v1/scheduler/stats", (req, res) => {
  res.json(snapshotScheduler.getStats());
});

// REMOVED: POST /api/v1/history/downsample.
//
// CRITICAL. The comment called it "(admin)" and that was the entire access
// control: no auth, not even the same-origin gate. It passed req.body straight
// into downsampleAll, so {"fullResDays":0,"maxDays":0} deleted every row in
// portfolio_snapshots for every tracked wallet, plus the orphan sweep over
// token_snapshots. An unauthenticated request wiped all portfolio history.
//
// Nothing is lost by removing it: downsampleAll() already ran at startup, and
// it now also runs on a 24-hour interval (see startBackgroundWork). Note the
// review's claim that "the scheduler already downsamples" was not quite right —
// it was a startup-only call, which is why the interval was added.

// Top XLM whales leaderboard
const EXCLUDED_WHALES = new Set([
  "GALAXYVOIDAOPZTDLHILAJQKCVVFMD4IKLXLSZV5YHO7VY74IWZILUTO", // burned
  // SDF mandate addresses
  "GB6NVEN5HSUBKMYCE5ZOWSK5K23TBWRUQLZY3KNMXUZ3AQ2ESC4MY4AQ",
  "GATL3ETTZ3XDGFXX2ELPIKCZL7S5D2HY3VK4T7LRPD6DW5JOLAEZSZBA",
  "GAKGC35HMNB7A3Q2V5SQU6VJC2JFTZB6I7ZW77SJSMRCOX2ZFBGJOCHH",
  "GAPV2C4BTHXPL2IVYDXJ5PUU7Q3LAXU7OAQDP7KVYHLCNM2JTAJNOQQI",
  "GCVJDBALC2RQFLD2HYGQGWNFZBCOD2CPOTN3LE7FWRZ44H2WRAVZLFCU",
  "GC3ITNZSVVPOWZ5BU7S64XKNI5VPTRSBEXXLS67V4K6LEUETWBMTE7IH",
  "GBEVKAYIPWC5AQT6D4N7FC3XGKRRBMPCAMTO3QZWMHHACLHTMAHAM2TP",
  "GDUY7J7A33TQWOSOQGDO776GGLM3UQERL4J3SPT56F6YS4ID7MLDERI4",
  "GCPWKVQNLDPD4RNP5CAXME4BEDTKSSYRR4MMEL4KG65NEGCOGNJW7QI2",
  "GDKIJJIKXLOM2NRMPNQZUUYK24ZPVFC6426GZAEP3KUK6KEJLACCWNMX",
  "GDWXQOTIIDO2EUK4DIGIBLEHLME2IAJRNU6JDFS5B2ZTND65P7J36WQZ",
  "GAMGGUQKKJ637ILVDOSCT5X7HYSZDUPGXSUW67B2UKMG2HEN5TPWN3LQ",
  "GANII5Y2LABEBK74NWNKS4NREX2T52YTBGQDRVKVBFRIIF5VE4ORYOVY",
  "GBFZPAHO24P7ZVZCMI5SXZR53UYD325OWSSWWHHVLBNN56LU5YZJJFNP",
]);

// Stellar Expert's holder lists aren't free any more: its API answers HTTP 402
// Payment Required (x402, 0.02 USDC a request) for asset holders, accounts and
// contracts. Both leaderboards on the home page come from those lists, so they
// say this instead of "No data available".
const SE_PAYMENT_REQUIRED = "Stellar Expert, which supplies the holder lists, now charges for them.";

// The XLM leaderboard is kept 10 minutes. It was read afresh on every home
// page visit: a Stellar Expert request and ten Horizon account loads.
const WHALES_TTL = 10 * 60_000;
let whalesCache = null; // { at, body }

app.get("/api/v1/whales", sameOriginOnly, async (req, res) => {
  if (whalesCache && Date.now() - whalesCache.at < WHALES_TTL) return res.json(whalesCache.body);
  try {
    // Fetch extra to have enough after filtering
    const response = await fetch("https://api.stellar.expert/explorer/public/asset/XLM/holders?order=desc&limit=40");
    if (response.status === 402) {
      whalesCache = { at: Date.now(), body: { whales: [], unavailable: SE_PAYMENT_REQUIRED } };
      return res.json(whalesCache.body);
    }
    const data = await response.json();
    const records = data._embedded?.records || [];

    const filtered = records
      .filter(a => !EXCLUDED_WHALES.has(a.address))
      .slice(0, 10);

    const h = getHorizon();
    const whales = await Promise.all(filtered.map(async (a) => {
      const xlmBalance = Math.round(parseInt(a.balance) / 10_000_000);
      let assetCount = null;
      try {
        const account = await h.loadAccount(a.address);
        assetCount = account.balances.length; // includes native XLM + all trustlines
      } catch (e) { /* leave null if account can't be loaded */ }
      return { address: a.address, balance: xlmBalance, assetCount };
    }));

    if (whales.length) whalesCache = { at: Date.now(), body: { whales } };
    res.json({ whales });
  } catch (e) {
    console.error("Whales error:", e.message);
    res.status(500).json({ error: "Failed to fetch whales" });
  }
});

// ── Portfolio Whale Scorer ────────────────────────────────────────────────────
// Strategy:
//  1. Fetch top holders of each of the 15 tracked assets from Stellar Expert.
//  2. Union those G... addresses (ignoring dust and contract addresses).
//  3. Score each candidate: classic assets via Horizon + Soroban balances from
//     the SE holder data (no extra RPC needed — SE already provides balances).
//  4. Rank by total non-XLM USD value across ALL assets, return top 10.
//  Results are cached 30 minutes and refreshed in the background.

const TRACKED_ASSETS = require("./lib/tracked-assets");
const PORTFOLIO_WHALE_TTL = 30 * 60 * 1000; // 30 minutes

let portfolioWhaleCache = null;
let portfolioWhaleComputing = false;
let holdersPaymentRequired = false; // set by fetchAssetHolders during a compute
let btcPriceUSD = 80000; // updated live before each compute run

async function refreshBTCPrice() {
  try {
    const res = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd");
    const data = await res.json();
    if (data?.bitcoin?.usd) btcPriceUSD = data.bitcoin.usd;
  } catch (e) { /* keep last known price */ }
}

// Fetch top holders for one asset from Stellar Expert.
// Returns array of { address, rawBalance } for G... addresses above the dust threshold.
async function fetchAssetHolders(asset) {
  const id = asset.kind === "soroban"
    ? asset.contractId
    : `${asset.code}-${asset.issuer}`;
  try {
    const res = await fetch(
      `https://api.stellar.expert/explorer/public/asset/${id}/holders?order=desc&limit=200`
    );
    if (res.status === 402) holdersPaymentRequired = true;
    if (!res.ok) return [];
    const data = await res.json();
    const records = data._embedded?.records || [];
    const decPow = Math.pow(10, asset.decimals || 7);
    return records
      .filter(r => (r.address || r.account || "").startsWith("G"))
      .filter(r => parseInt(r.balance || 0) / decPow >= (asset.minTokenBalance || 0))
      .map(r => ({ address: r.address || r.account, rawBalance: parseInt(r.balance || 0) }));
  } catch (e) {
    return [];
  }
}

// Score one candidate wallet across only the 15 tracked assets.
// Scoring against a fixed universe prevents junk/illiquid tokens from
// inflating values via thin SDEX orderbooks.
// sorobanBalances: Map<contractId, rawBalance> from SE holder data.
async function scoreWallet(h, address, sorobanBalances, classicPrices) {
  let totalUSD = 0;
  let assetCount = 0;

  // Classic tracked assets — look up Horizon balance, price from pre-fetched map
  const trackedClassic = TRACKED_ASSETS.filter(a => a.kind === "classic");
  try {
    const account = await h.loadAccount(address);
    for (const asset of trackedClassic) {
      const bal = account.balances.find(b =>
        b.asset_code === asset.code && b.asset_issuer === asset.issuer
      );
      if (!bal) continue;
      const amount = parseFloat(bal.balance);
      if (amount <= 0) continue;
      const priceUSD = classicPrices.get(`${asset.code}:${asset.issuer}`);
      if (!priceUSD) continue;
      totalUSD += amount * priceUSD;
      assetCount++;
    }
  } catch (e) { /* account may not load */ }

  // Soroban tracked assets — use balances already fetched from SE
  for (const asset of TRACKED_ASSETS.filter(a => a.kind === "soroban")) {
    const rawBal = sorobanBalances.get(asset.contractId);
    if (!rawBal || rawBal <= 0) continue;
    const amount = rawBal / Math.pow(10, asset.decimals || 7);
    if (amount <= 0) continue;
    const priceUSD = asset.priceHintUSD === "btc" ? btcPriceUSD : asset.priceHintUSD;
    if (priceUSD) {
      totalUSD += amount * priceUSD;
      assetCount++;
    }
  }

  return totalUSD > 0 ? { address, totalUSD, assetCount } : null;
}

// Fetch USD prices for all classic tracked assets in one CoinGecko batch call.
// Falls back to priceHintUSD when CoinGecko doesn't have a live price (a price
// CoinGecko stopped updating, like YieldBlox's since January, isn't one).
async function fetchClassicTrackedPrices() {
  const classics = TRACKED_ASSETS.filter(a => a.kind === "classic" && a.coingeckoId);
  const ids = classics.map(a => a.coingeckoId).join(",");
  const prices = new Map(); // `${code}:${issuer}` → priceUSD
  try {
    const res = await fetch(
      `https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd&include_last_updated_at=true`
    );
    const data = await res.json();
    for (const asset of classics) {
      const entry = data[asset.coingeckoId];
      const usd = pricingEngine.coingeckoIsLive(entry) ? entry.usd : asset.priceHintUSD;
      if (usd) prices.set(`${asset.code}:${asset.issuer}`, usd);
    }
  } catch (e) {
    // CoinGecko failed — fall back to hints only
    for (const asset of classics) {
      if (asset.priceHintUSD) prices.set(`${asset.code}:${asset.issuer}`, asset.priceHintUSD);
    }
  }
  return prices;
}

async function computePortfolioWhales() {
  if (portfolioWhaleComputing) return;
  portfolioWhaleComputing = true;
  holdersPaymentRequired = false;
  try {
    await refreshBTCPrice();

    // Step 1: fetch holders + prices in parallel
    console.log("[portfolio-whales] Fetching holders for all tracked assets...");
    const [holderLists, classicPrices] = await Promise.all([
      Promise.all(TRACKED_ASSETS.map(fetchAssetHolders)),
      fetchClassicTrackedPrices(),
    ]);
    console.log(`[portfolio-whales] Classic prices fetched: ${classicPrices.size} assets`);

    // No holder list at all, because Stellar Expert asked for payment: say
    // why there's no leaderboard.
    if (holderLists.every((l) => l.length === 0) && holdersPaymentRequired) {
      console.warn("[portfolio-whales] Stellar Expert answered 402 Payment Required for every holder list");
      portfolioWhaleCache = { whales: [], computedAt: new Date().toISOString(), unavailable: SE_PAYMENT_REQUIRED };
      return;
    }

    // Step 2: build candidate map — address → soroban balances
    // Also union all G... addresses into a candidate set
    const sorobanBalanceMap = new Map(); // address → Map<contractId, rawBalance>
    const candidateSet = new Set();

    TRACKED_ASSETS.forEach((asset, idx) => {
      for (const { address, rawBalance } of holderLists[idx]) {
        if (EXCLUDED_WHALES.has(address)) continue;
        candidateSet.add(address);
        if (asset.kind === "soroban") {
          if (!sorobanBalanceMap.has(address)) sorobanBalanceMap.set(address, new Map());
          sorobanBalanceMap.get(address).set(asset.contractId, rawBalance);
        }
      }
    });

    const candidates = [...candidateSet];
    console.log(`[portfolio-whales] ${candidates.length} unique candidates across all assets`);

    // Step 3: score each candidate in batches to stay under Horizon rate limits
    const h = getHorizon();
    const all = [];
    const BATCH = 20;

    for (let i = 0; i < candidates.length; i += BATCH) {
      const batch = candidates.slice(i, i + BATCH);
      const results = await Promise.all(batch.map(addr =>
        scoreWallet(h, addr, sorobanBalanceMap.get(addr) || new Map(), classicPrices)
      ));
      for (const r of results) { if (r) all.push(r); }
    }

    const whales = all.sort((a, b) => b.totalUSD - a.totalUSD).slice(0, 10);
    portfolioWhaleCache = { whales, computedAt: new Date().toISOString() };
    console.log(`[portfolio-whales] Done. ${whales.length} results, top: $${Math.round(whales[0]?.totalUSD || 0).toLocaleString()}`);
  } catch (e) {
    console.error("[portfolio-whales] Compute error:", e.message);
  } finally {
    portfolioWhaleComputing = false;
  }
}

// Kick off on startup, refresh every 30 minutes. Gated on a real boot so that
// requiring this module from a test doesn't launch a multi-minute stellar.expert
// + Horizon crawl and doesn't hold the event loop open.
if (require.main === module) {
  computePortfolioWhales();
  setInterval(computePortfolioWhales, PORTFOLIO_WHALE_TTL).unref?.();
}

app.get("/api/v1/portfolio-whales", sameOriginOnly, async (req, res) => {
  if (req.query.refresh === "1" && !portfolioWhaleComputing) {
    computePortfolioWhales();
  }

  if (!portfolioWhaleCache) {
    const deadline = Date.now() + 180_000; // wait up to 3 min on first run
    while (!portfolioWhaleCache && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 500));
    }
  }

  if (!portfolioWhaleCache) {
    return res.status(503).json({ error: "Still computing — try again in a moment" });
  }

  const stale = Date.now() - new Date(portfolioWhaleCache.computedAt).getTime() > PORTFOLIO_WHALE_TTL;
  if (stale && !portfolioWhaleComputing) computePortfolioWhales();

  res.json({
    whales: portfolioWhaleCache.whales,
    computedAt: portfolioWhaleCache.computedAt,
    refreshing: portfolioWhaleComputing,
    ...(portfolioWhaleCache.unavailable ? { unavailable: portfolioWhaleCache.unavailable } : {}),
  });
});

// security.txt (RFC 9116): where to report a security issue. Served by hand:
// express.static skips dot-folders like .well-known. /security.txt is the
// older location some scanners still try. (sendFile serves a .txt as
// text/plain; charset=utf-8, as the RFC asks.)
const SECURITY_TXT_PATH = path.join(__dirname, "security.txt");
app.get(["/.well-known/security.txt", "/security.txt"], (req, res) => {
  res.sendFile(SECURITY_TXT_PATH);
});

// Health check
app.get("/api/health", (req, res) => {
  res.json({
    status: "ok",
    network: "mainnet",
    // Resolved client IP as the rate limiter sees it. If this is a Cloudflare
    // edge address rather than a real client, TRUST_PROXY_HOPS is too low and
    // every visitor is sharing one rate-limit bucket.
    clientIp: req.ip,
    sorobanRpc: require("./lib/soroban-rpc").SOROBAN_RPC_URL,
    configuredProtocols: PROTOCOL_ADAPTERS.filter((a) => a.isConfigured()).map((a) => a.protocolId),
    registeredSorobanTokens: getRegistry().filter((t) => t.enabled).length,
    historyDb: historyDb.getStats(),
    scheduler: snapshotScheduler.getStats(),
    timestamp: new Date().toISOString(),
  });
});

// Serve frontend
app.get("/", (req, res) => {
  res.setHeader("Cache-Control", "no-cache, must-revalidate");
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// ── Background Snapshot Scheduler ────────────────────────────────────────────

// How long the snapshot scheduler waits for one protocol's positions. A
// background job can wait longer than a page load (ADAPTER_TIMEOUT_MS), but
// not forever: a request that never settles would stall every snapshot.
const SNAPSHOT_ADAPTER_TIMEOUT_MS = 60_000;

/**
 * Fetch a full portfolio for a given address/network.
 * Used by the scheduler to take snapshots without an HTTP request.
 * defiDegraded lists the protocols whose positions could not be read (they
 * failed or timed out): they are missing from the totals, so the scheduler
 * does not record such a portfolio as a snapshot.
 */
async function fetchPortfolioForScheduler(address) {
  const h = _deps.getHorizon();
  const account = await h.loadAccount(address);
  const xlmPrice = await _deps.getXLMPrice();

  const balances = [];
  let totalValueUSD = 0;
  const trustlinePrices = await priceTrustlines(account.balances);

  for (const bal of account.balances) {
    const amount = parseFloat(bal.balance);

    if (bal.asset_type === "native") {
      const valueUSD = amount * xlmPrice.usd;
      totalValueUSD += valueUSD;
      balances.push({
        type: "native",
        asset: { code: "XLM", issuer: null },
        balance: bal.balance,
        valueUSD,
        price: xlmPrice,
      });
    } else if (bal.asset_type === "liquidity_pool_shares") {
      balances.push({ type: "lp_share", poolId: bal.liquidity_pool_id, shares: bal.balance, valueUSD: 0 });
    } else {
      // Skip empty trustlines (drained tokens).
      if (amount === 0) continue;

      const code = bal.asset_code;
      const issuer = bal.asset_issuer;
      let price = null;
      let valueUSD = 0;

      price = trustlinePrices.get(`${code}:${issuer}`) ?? null;
      if (price) valueUSD = amount * price.usd;

      totalValueUSD += valueUSD;
      balances.push({
        type: "token",
        asset: { code, issuer },
        balance: bal.balance,
        valueUSD,
        price,
      });
    }
  }

  // Soroban tokens
  try {
    const sorobanTokens = await _deps.resolveSorobanTokens(address);
    for (const st of sorobanTokens) {
      totalValueUSD += st.valueUSD || 0;
      balances.push(st);
    }
  } catch (e) { /* ignore for scheduler */ }

  // Auto-discovered Soroban tokens (cached, so usually a no-op in the scheduler loop)
  try {
    const rawDiscovered = await _deps.discoverSorobanTokens(address);
    const discoveredTokens = await dedupSACsAgainstClassicBalances(rawDiscovered, balances);
    for (const dt of discoveredTokens) {
      totalValueUSD += dt.valueUSD || 0;
      balances.push(dt);
    }
  } catch (e) { /* ignore for scheduler */ }

  // DeFi positions: every adapter in parallel, each given
  // SNAPSHOT_ADAPTER_TIMEOUT_MS. A failure used to be ignored, so the
  // portfolio (and the snapshot recorded from it) simply left that protocol
  // out; it is now listed in defiDegraded.
  const defiPositions = [];
  const defiDegraded = [];
  const configured = PROTOCOL_ADAPTERS.filter((a) => a.isConfigured());
  const results = await Promise.allSettled(
    configured.map((a) =>
      withTimeout(a.getPositions(address, { xlmPrice }), SNAPSHOT_ADAPTER_TIMEOUT_MS, a.name || "adapter")
    )
  );
  const entries = [];
  results.forEach((r, i) => {
    const name = configured[i].name || "adapter";
    if (r.status === "rejected") {
      console.warn(`[Scheduler] ${name} positions unavailable for ${address}: ${r.reason?.message}`);
      defiDegraded.push(name);
      return;
    }
    entries.push({ adapter: configured[i], positions: r.value || [] });
  });
  // A pool LP Positions found that another adapter reports counts once.
  for (const { positions } of dropFallbackLpDuplicates(entries)) {
    for (const pos of positions) {
      totalValueUSD += pos.valueUSD || 0;
      defiPositions.push(pos);
    }
  }

  return {
    address,
    network: "mainnet",
    totalValueUSD,
    xlmPrice,
    balanceCount: balances.length,
    balances,
    defiPositions,
    defiDegraded,
  };
}

// Initialize scheduler with the portfolio fetch function
snapshotScheduler.init(fetchPortfolioForScheduler);

const PORT = process.env.PORT || 4000;
// Public API + portfolio profiles
app.use(createPublicApiRoutes(fetchPortfolioForScheduler));

// Every registered adapter must carry a protocolId — /api/health reports them
// and a missing one shows up as a `null` in the list (BlendAdapter did exactly
// that in production). Fail loudly at boot rather than serving a null forever.
function assertAdaptersConfigured(adapters = PROTOCOL_ADAPTERS) {
  const nameless = adapters.filter((a) => !a || typeof a.protocolId !== "string" || !a.protocolId);
  if (nameless.length > 0) {
    throw new Error(
      `[boot] ${nameless.length} protocol adapter(s) have no protocolId: ` +
      nameless.map((a) => a?.name || a?.protocolLabel || "<unnamed>").join(", ")
    );
  }
}

function startBackgroundWork() {
  // Start background snapshot scheduler
  snapshotScheduler.start();

  // Start hourly RWA yield refresh (Centrifuge today; more issuers to come)
  rwaYieldFetcher.start();

  // Start DeFi Explorer background refresh (protocol & pool directory)
  defiExplorer.start();

  // Start FX efficiency ladder refresh (EURC/CETES/TESOURO depth tables)
  fxEfficiency.start();

  // Prune old snapshots at startup and then daily. This used to be startup-only
  // (with a comment saying it "could be scheduled via cron too"), which meant
  // pruning only ever happened on deploy — and it was also exposed as an
  // unauthenticated POST /api/v1/history/downsample that could wipe every
  // snapshot in the database. The route is gone; this is the only caller.
  const runDownsample = () => {
    try {
      const result = historyDb.downsampleAll();
      if (result.totalDeletedRows > 0) {
        console.log(`[Cleanup] Downsampled ${result.totalDeletedRows} old snapshots across ${result.walletsProcessed} wallets`);
      }
    } catch (e) {
      console.error("[Cleanup] Downsample error:", e.message);
    }
  };
  setTimeout(runDownsample, 30_000).unref?.();
  setInterval(runDownsample, 24 * 60 * 60_000).unref?.();
}

// A stray rejection used to take the whole process down — notably
// snapshot-scheduler's tick(), whose getTrackedWallets() sits in a
// try/finally with no catch and whose callers discard the promise. A
// SQLITE_BUSY there killed the server. Log and keep serving instead.
function installProcessHandlers() {
  process.on("unhandledRejection", (reason) => {
    console.error("[process] Unhandled rejection:", reason instanceof Error ? reason.stack : reason);
  });
  process.on("SIGTERM", () => {
    console.log("[process] SIGTERM — closing database and exiting");
    try { historyDb.db.close(); } catch (e) { console.error("[process] DB close failed:", e.message); }
    process.exit(0);
  });
}

// Only boot when run directly. `require("./server")` must be side-effect free
// so tests can mount the app without opening a port or starting timers.
if (require.main === module) {
  assertAdaptersConfigured();
  installProcessHandlers();
  app.listen(PORT, () => {
    console.log(`Stellar Scope API running on http://localhost:${PORT}`);
    console.log(`Dashboard: http://localhost:${PORT}`);
    console.log(`[history-db] Using database at ${historyDb.DB_PATH}`);
    const { storage, warning } = historyDb.describeStorage();
    if (warning) {
      console.warn(`[history-db] WARNING (${storage}): ${warning}`);
    }
    startBackgroundWork();
  });
}

module.exports = { app, __setTestDeps, assertAdaptersConfigured, PROTOCOL_ADAPTERS, dedupSACsAgainstClassicBalances, fetchPortfolioForScheduler };
