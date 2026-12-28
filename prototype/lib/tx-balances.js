/**
 * What a transaction did to each wallet's balances, netted per asset, for
 * the transaction page (#/tx/<hash>): "−0.09898 XLM" for the wallet that
 * sprayed 0.001 XLM to 98 others, "+0.001 XLM" for each of those.
 *
 * The balance changes are the full-history CSV's (lib/history-export.js
 * buildRows): from Horizon's effects for the transaction (credits, debits,
 * new accounts, trades, pool deposits and withdrawals), plus the network fee
 * for the wallet that paid it. So a failed transaction shows just its fee.
 * Only wallets (G…) have effects; contracts' own balances aren't included.
 *
 * balanceChanges(tx, ops, effects) → [{ account, changes: [{ asset,
 * asset_id, amount }], fee }], the wallet that paid the fee first, then in
 * the order the effects name them. amount is signed, 7 decimals, and
 * includes the fee; fee is the fee paid ("0.0000980") or null. Assets that
 * net to zero are left out, and wallets with nothing left.
 */

const { buildRows } = require("./history-export");

const STROOPS = 10_000_000n;
const ACCOUNT = /^G[A-Z2-7]{55}$/;

function toStroops(amount) {
  const m = /^(-?)(\d+)(?:\.(\d{1,7}))?$/.exec(String(amount));
  if (!m) return null;
  const v = BigInt(m[2]) * STROOPS + BigInt((m[3] || "").padEnd(7, "0"));
  return m[1] ? -v : v;
}

function fromStroops(n) {
  const a = n < 0n ? -n : n;
  return `${n < 0n ? "-" : ""}${a / STROOPS}.${String(a % STROOPS).padStart(7, "0")}`;
}

function balanceChanges(tx, ops, effects) {
  const feePayer = tx.fee_account || tx.source_account;
  const accounts = [...new Set([feePayer, ...effects.map((e) => e.account)])].filter((a) => ACCOUNT.test(a || ""));
  const out = [];
  for (const account of accounts) {
    const mine = effects.filter((e) => e.account === account);
    const rows = buildRows(account, { effects: mine, operations: ops, transactions: [tx] });
    const net = new Map(); // asset_id + code -> { asset, asset_id, stroops }
    let fee = null;
    for (const r of rows) {
      const v = toStroops(r.amount);
      if (v === null) continue;
      if (r.type === "network fee") fee = fromStroops(-v);
      const key = `${r.asset_id}:${r.asset}`;
      const prev = net.get(key) || { asset: r.asset, asset_id: r.asset_id, stroops: 0n };
      prev.stroops += v;
      net.set(key, prev);
    }
    const changes = [...net.values()].filter((c) => c.stroops !== 0n).map((c) => ({ asset: c.asset, asset_id: c.asset_id, amount: fromStroops(c.stroops) }));
    if (changes.length) out.push({ account, changes, fee });
  }
  return out;
}

module.exports = { balanceChanges };
