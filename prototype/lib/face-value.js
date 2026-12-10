/**
 * The RWA tab's value for a bond that has no market price and whose issuer
 * still holds much of what it issued: NYALA's crypto securities (German
 * eWpG bonds on Stellar, e.g. SPX and DN). Valued at face value, counting
 * only the units investors hold.
 *
 * Each such bond's whole issue goes, at issuance, to one account (the
 * catalog's faceValue.distributionAccount), which hands units out to
 * investors as they buy: SPX's got all 20,000 on 2026-03-10 and had sent
 * out 3,588 by 2026-12-10; DN's got all 110,000 on 2026-09-07 and had sent
 * out 7,246. Units still there are nobody's investment, so
 *   held by investors = every unit issued (lib/horizon-supply.js)
 *                     - the distribution account's balance
 * and the value is that × the face value × the face currency's USD rate.
 * Counting every unit issued would show SPX at 5.7 times, and DN at 15
 * times, what investors hold.
 */

const { classicSupply } = require("./horizon-supply");

const ACCOUNT = /^G[A-Z2-7]{55}$/;

function balanceOf(account, code, issuer) {
  const line = (account?.balances || []).find((b) => b.asset_code === code && b.asset_issuer === issuer);
  if (!line) return 0;
  const n = Number(line.balance);
  return Number.isFinite(n) && n >= 0 ? n : NaN;
}

/**
 * @param {object} a Catalog asset: { code, issuer, faceValue: { amount, currency, distributionAccount } }.
 * @param {object} opts { horizonUrl, fxUsd: USD per unit of faceValue.currency }.
 * @returns {Promise<{units, issued, usd, source}|null>} null when anything
 *   can't be read: no figure rather than a wrong one.
 */
async function placedAtFaceValue(a, { horizonUrl, fxUsd }) {
  const fv = a?.faceValue;
  if (!fv || !(fv.amount > 0) || !ACCOUNT.test(fv.distributionAccount || "") || !(fxUsd > 0)) return null;
  try {
    const [assetRes, distRes] = await Promise.all([
      fetch(`${horizonUrl}/assets?asset_code=${encodeURIComponent(a.code)}&asset_issuer=${encodeURIComponent(a.issuer)}`),
      fetch(`${horizonUrl}/accounts/${fv.distributionAccount}`),
    ]);
    if (!assetRes.ok) return null;
    const record = (await assetRes.json())?._embedded?.records?.[0];
    const issued = classicSupply(record);
    if (!Number.isFinite(issued) || issued <= 0) return null;
    // An account that's gone (merged) holds nothing.
    let held = 0;
    if (distRes.status !== 404) {
      if (!distRes.ok) return null;
      held = balanceOf(await distRes.json(), a.code, a.issuer);
      if (!Number.isFinite(held)) return null;
    }
    const units = Math.max(0, Math.round((issued - held) * 1e7) / 1e7);
    const fmt = (n) => n.toLocaleString("en-US", { maximumFractionDigits: 7 });
    return {
      units,
      issued,
      usd: units * fv.amount * fxUsd,
      source: `Horizon: ${fmt(units)} of the ${fmt(issued)} units issued are with investors (the rest sit in the issuer's distribution account) × face value ${fv.currency} ${fmt(fv.amount)}${fv.currency === "USD" ? "" : ` × ${fv.currency}/USD`}`,
    };
  } catch (e) {
    console.warn(`[face-value] ${a.code}: ${e.message}`);
    return null;
  }
}

module.exports = { placedAtFaceValue };
