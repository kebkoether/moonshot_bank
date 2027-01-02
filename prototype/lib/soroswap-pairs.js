/**
 * Soroswap's pairs, in the factory's order: all_pairs(0) … all_pairs(n - 1).
 *
 * Shared by LP Discovery (a wallet's Soroswap positions) and the DeFi tab's
 * Soroswap card, which each used to read the whole list on their own and
 * dropped any pair whose all_pairs(i) read failed (after one 429 retry), then
 * kept that shorter list for an hour: a position in a missing pair didn't
 * show, with no sign anything was missing.
 *
 * Now the list is complete or not used:
 * - The factory only adds pairs, so all_pairs(i) never changes: each read is
 *   kept, and a refresh (hourly) asks for the length and any pair not read yet.
 * - A pair that still can't be read (after the RPC layer's retries and one
 *   slower pass) fails the refresh. A complete list read before is then served
 *   (it lacks only pairs added since) and the refresh is tried again in a
 *   minute; with none, the call throws, so LP Discovery fails visibly (the
 *   server serves its last good result or marks it degraded) and the DeFi tab
 *   keeps its last good Soroswap card.
 * - Callers at the same moment share one refresh.
 */

// Bound at require time, as in the adapters (tests install their mocks first).
const { simulateContractCall } = require("./soroban-rpc");
const { nativeToScVal, scValToNative, StrKey } = require("@stellar/stellar-sdk");

const SOROSWAP_FACTORY = "CA4HEQTL2WPEUYKYKCDOHCDNIV4QHNJ7EL4J4NQ6VADP7SYHVRYZ7AW2";
const REFRESH_MS = 60 * 60_000; // new pairs are rare
const RETRY_MS = 60_000;        // after a failed refresh, with an older list to serve
const CONCURRENCY = 10;

const _byIndex = new Map(); // i -> all_pairs(i), never changes
let _list = { pairs: [], ts: 0, retryAt: 0 }; // ts 0: no complete list yet
let _refreshing = null;

function _sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/** Read each index (bounded concurrency); returns the ones that failed, with a sample error. */
async function _readPairs(indices, concurrency) {
  const failed = [];
  let sample = null;
  let next = 0;
  async function pump() {
    while (next < indices.length) {
      const i = indices[next++];
      try {
        const v = scValToNative(await simulateContractCall(SOROSWAP_FACTORY, "all_pairs", [nativeToScVal(i, { type: "u32" })]));
        const id = typeof v === "string" ? v : v?.toString?.();
        if (!StrKey.isValidContract(String(id))) throw new Error(`all_pairs(${i}) answered ${String(id).slice(0, 60)}`);
        _byIndex.set(i, id);
      } catch (e) {
        failed.push(i);
        sample = sample || e;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, indices.length) }, pump));
  return { failed, sample };
}

async function _refresh() {
  try {
    const total = Number(scValToNative(await simulateContractCall(SOROSWAP_FACTORY, "all_pairs_length")));
    if (!Number.isSafeInteger(total) || total < 0) throw new Error(`all_pairs_length answered ${total}`);
    const missing = [];
    for (let i = 0; i < total; i++) if (!_byIndex.has(i)) missing.push(i);
    let { failed, sample } = await _readPairs(missing, CONCURRENCY);
    if (failed.length > 0) {
      await _sleep(500 + Math.random() * 500);
      ({ failed, sample } = await _readPairs(failed, 2));
    }
    if (failed.length > 0) {
      throw new Error(`${failed.length} of ${total} all_pairs reads failed (${sample?.message || sample})`);
    }
    const pairs = Array.from({ length: total }, (_, i) => _byIndex.get(i));
    if (missing.length > 0) console.log(`[soroswap-pairs] ${pairs.length} pairs (${missing.length} read now)`);
    _list = { pairs, ts: Date.now(), retryAt: 0 };
    return pairs;
  } catch (e) {
    if (_list.ts > 0) {
      console.warn(`[soroswap-pairs] refresh failed, serving the ${_list.pairs.length} pairs read before: ${e.message}`);
      _list = { ..._list, retryAt: Date.now() + RETRY_MS };
      return _list.pairs;
    }
    throw new Error(`Soroswap's pair list couldn't be read: ${e.message}`);
  }
}

/**
 * Every Soroswap pair's contract id, in the factory's order.
 * `refresh: true` reads the length (and any new pairs) now, as the server's
 * warm-up does, instead of waiting out the hour.
 */
async function soroswapPairAddresses({ refresh = false } = {}) {
  const now = Date.now();
  if (!refresh && _list.ts > 0 && (now - _list.ts < REFRESH_MS || now < _list.retryAt)) return _list.pairs;
  if (!_refreshing) _refreshing = _refresh().finally(() => { _refreshing = null; });
  return _refreshing;
}

function _resetForTests() {
  _byIndex.clear();
  _list = { pairs: [], ts: 0, retryAt: 0 };
  _refreshing = null;
}

module.exports = { soroswapPairAddresses, SOROSWAP_FACTORY, _resetForTests };
