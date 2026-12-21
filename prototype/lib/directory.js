/**
 * Names and tags for Stellar accounts and contracts from Stellar Expert's
 * public directory (api.stellar.expert/explorer/directory, free, no key):
 * "Burn Account", "Kraken" (exchange, memo-required), "SDF Growth 1" (sdf),
 * "Scam" (malicious, unsafe)... over 8,000 entries on 2026-12-21, most of
 * them accounts and contracts marked malicious or unsafe.
 *
 * directoryEntries(addresses) → { entries: Map(address → { name, domain,
 * tags }), failed }. Looked up 40 at a time (the API refuses a request
 * naming about 100), 5 s each. Every answer is kept a day, a miss too.
 * failed: some couldn't be looked up just now (they're left out, and
 * asked again next time).
 *
 * Under the tests (NODE_ENV=test) nothing is fetched unless a test gives a
 * fetch with _setFetch: route tests mustn't reach the internet.
 */

const BASE = process.env.STELLAR_EXPERT_DIRECTORY || "https://api.stellar.expert/explorer/directory";
const BATCH = 40;
const TTL_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 5000;
const ADDRESS = /^[GC][A-Z2-7]{55}$/;

const cache = new Map(); // address -> { at, entry: {...} | null }
let fetchImpl = null;

function _setFetch(f) { fetchImpl = f; cache.clear(); }

async function lookUp(batch, fetcher) {
  const url = `${BASE}?limit=200&${batch.map((a) => `address[]=${a}`).join("&")}`;
  const res = await fetcher(url, { headers: { "User-Agent": "StellarScope/1.0" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Stellar Expert directory HTTP ${res.status}`);
  const body = await res.json();
  const records = body && body._embedded && Array.isArray(body._embedded.records) ? body._embedded.records : [];
  return records;
}

async function directoryEntries(addresses, { now = Date.now } = {}) {
  const wanted = [...new Set((addresses || []).filter((a) => typeof a === "string" && ADDRESS.test(a)))];
  const entries = new Map();
  const missing = [];
  for (const a of wanted) {
    const hit = cache.get(a);
    if (hit && now() - hit.at < TTL_MS) { if (hit.entry) entries.set(a, hit.entry); } else missing.push(a);
  }
  const fetcher = fetchImpl || (process.env.NODE_ENV === "test" ? null : (...args) => fetch(...args));
  if (!fetcher || missing.length === 0) return { entries, failed: false };
  let failed = false;
  const batches = [];
  for (let i = 0; i < missing.length; i += BATCH) batches.push(missing.slice(i, i + BATCH));
  await Promise.all(batches.map(async (batch) => {
    try {
      const found = new Map();
      for (const r of await lookUp(batch, fetcher)) {
        if (r && batch.includes(r.address)) {
          found.set(r.address, { name: typeof r.name === "string" ? r.name : null, domain: typeof r.domain === "string" ? r.domain : null, tags: Array.isArray(r.tags) ? r.tags.filter((t) => typeof t === "string") : [] });
        }
      }
      for (const a of batch) {
        const entry = found.get(a) || null;
        cache.set(a, { at: now(), entry });
        if (entry) entries.set(a, entry);
      }
    } catch (e) {
      failed = true;
      console.error("Directory lookup error:", e.message);
    }
  }));
  return { entries, failed };
}

/** Whether a directory entry marks its account or contract as malicious or unsafe. */
const isFlagged = (entry) => !!entry && entry.tags.some((t) => t === "malicious" || t === "unsafe");

module.exports = { directoryEntries, isFlagged, BATCH, _setFetch };
