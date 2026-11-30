/**
 * The XLM a wallet can spend, counted the way the network counts it.
 *
 * An account must keep a minimum balance of
 *   (2 + subentries + entries it sponsors − entries sponsored for it) × base reserve
 * and the base reserve is 0.5 XLM, so an account with no subentries keeps
 * 1 XLM. XLM offered for sale in its open DEX offers (Horizon's
 * selling_liabilities) is locked too. A payment can send the rest, less the
 * transaction fee.
 *
 * Exact to the stroop (BigInt), since an "available" figure that's a stroop
 * too high is a payment that fails.
 */

// 0.5 XLM: the network's base reserve since protocol 11 (2019); mainnet's
// ledgers still report base_reserve_in_stroops 5000000.
const BASE_RESERVE_STROOPS = 5_000_000n;

function toStroops(amount) {
  const m = /^(\d+)(?:\.(\d{1,7}))?$/.exec(String(amount ?? "0").trim());
  if (!m) throw new Error(`not an XLM amount: ${amount}`);
  return BigInt(m[1]) * 10_000_000n + BigInt((m[2] || "").padEnd(7, "0"));
}

function fromStroops(stroops) {
  const s = stroops.toString().padStart(8, "0");
  return `${s.slice(0, -7)}.${s.slice(-7)}`;
}

/**
 * @param account Horizon's account record (subentry_count, num_sponsoring, num_sponsored)
 * @param native  its native balance line (balance, selling_liabilities)
 * @returns {{ reserved: string, inOffers: string, available: string }} 7-decimal XLM
 */
function xlmAvailable(account, native) {
  const entries = 2n + BigInt(account.subentry_count || 0)
    + BigInt(account.num_sponsoring || 0) - BigInt(account.num_sponsored || 0);
  const reserved = entries * BASE_RESERVE_STROOPS;
  const inOffers = toStroops(native.selling_liabilities || "0");
  const left = toStroops(native.balance) - reserved - inOffers;
  return {
    reserved: fromStroops(reserved),
    inOffers: fromStroops(inOffers),
    available: fromStroops(left > 0n ? left : 0n),
  };
}

module.exports = { xlmAvailable, BASE_RESERVE_STROOPS, _toStroops: toStroops, _fromStroops: fromStroops };
