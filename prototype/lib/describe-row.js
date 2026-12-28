/**
 * The history file's description column: one plain sentence for each row of
 * lib/history-export.js, from lib/describe.js.
 *
 * Most rows take their operation's sentence: a swap's two rows both read
 * "Swapped 5 XLM for 2,683.84 AQUA on Aquarius". Some rows say more than
 * their operation can:
 * - network fees, including failed transactions and fees paid for another
 *   account ("Paid a network fee of 0.00316 XLM");
 * - trades, when an order of the wallet's fills: as it was placed, as it was
 *   updated, or later, through another account's operation ("Sold 67.66 SHX
 *   for 1.82 XLM through an open order");
 * - claims, with the amount, and who sent it, or that it was the wallet's
 *   own lock or set-aside coming back ("Got back 10,000 LMX locked on Aug 31,
 *   2026"): the operation has no amount, the row does;
 * - wallet closures, with the amount moved;
 * - Blend: each request on its own row, when no other request in the call
 *   uses the asset (describe.js blendLeg);
 * - another wallet's smart contract call: the row's own amount, as the
 *   call's total says little of it.
 * A row whose amount its sentence doesn't say gets it added in brackets:
 * "Added 0.1 XLM and 0.0218 USDC to the XLM/USDC pool (received 0.0347 pool
 * shares)".
 *
 * Each sentence comes with the rule that wrote it (the page uses it to name
 * the user's own wallets, public/history-csv.js).
 */

const { describe, blendLeg, fmtAmount, fmtDate, assetLabel, canonicalLabel, short } = require("./describe");
const { lookalikes } = require("./lookalike");

const opIdOf = (effect) => String(effect.paging_token).split("-")[0];

const abs = (amount) => String(amount).replace(/^-/, "");
const labelOf = (row) => (row.asset === "pool shares" ? "pool shares" : row.asset_id === "native" ? "XLM" : assetLabel(row.asset, row.asset_id));
/** "81.13 EURC": a row's amount, rounded as the sentences round. */
const words = (row) => `${fmtAmount(abs(row.amount))} ${labelOf(row)}`;

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Whether the sentence says this amount, as a whole: "1 USDC" isn't in "21 USDC". */
const says = (text, amountWords) => new RegExp(`(^|[^\\d.,])${escapeRe(amountWords)}(?![\\w])`).test(text);

/** The sentence, with the row's amount added when it doesn't say it. */
function withAmount(text, row) {
  const w = words(row);
  if (says(text, w)) return text;
  return `${text} (${row.amount.startsWith("-") ? "sent" : "received"} ${w})`;
}

const OFFER_TYPES = new Set(["manage_sell_offer", "manage_buy_offer", "create_passive_sell_offer"]);

/**
 * A describer for one wallet's history: { leg(effect, op, row), fee(tx, row) },
 * each → { text, rule }.
 * ctx: { dustBelowXLM, opsComplete (false: Horizon couldn't list the
 * wallet's operations) }.
 */
function rowDescriber(address, { effects, operations }, ctx = {}) {
  const opsComplete = ctx.opsComplete !== false;
  const ops = new Map(operations.map((o) => [String(o.id), o]));
  const marks = lookalikes(operations, address);
  const base = { address, dustBelowXLM: ctx.dustBelowXLM };
  const said = (op) => describe(op, { ...base, lookalikeOf: marks.get(op.id) || null });

  // Claimable balances: which were the wallet's own (and how), and who sent the others.
  const created = new Map(); // balance id → the operation that created it, when this wallet did
  const sentBy = new Map(); // balance id → who created it for this wallet
  for (const e of effects) {
    const op = ops.get(opIdOf(e));
    if (e.type === "claimable_balance_created" && op) created.set(e.balance_id, op);
    if (e.type === "claimable_balance_claimant_created" && op && op.source_account !== address) sentBy.set(e.balance_id, op.source_account);
  }

  function trade(e, op, row) {
    // The wallet's side: what it sold and what it got.
    const pool = e.type === "liquidity_pool_trade";
    const sold = pool ? { amount: e.bought.amount, label: canonicalLabel(e.bought.asset) }
      : { amount: e.sold_amount, label: e.sold_asset_type === "native" ? "XLM" : assetLabel(e.sold_asset_code, e.sold_asset_issuer) };
    const got = pool ? { amount: e.sold.amount, label: canonicalLabel(e.sold.asset) }
      : { amount: e.bought_amount, label: e.bought_asset_type === "native" ? "XLM" : assetLabel(e.bought_asset_code, e.bought_asset_issuer) };
    const s = `${fmtAmount(sold.amount)} ${sold.label}`;
    const g = `${fmtAmount(got.amount)} ${got.label}`;
    const own = op && op.source_account === address && OFFER_TYPES.has(op.type);
    const text = own && op.type === "manage_buy_offer" ? `Bought ${g} with ${s}` : `Sold ${s} for ${g}`;
    const where = pool ? " in a liquidity pool" : "";
    if (own) {
      const isNew = op.offer_id == null || String(op.offer_id) === "0";
      return { text: `${text}${where} as its order was ${isNew ? "placed" : "updated"}`, rule: isNew ? "trade-placed" : "trade-updated" };
    }
    // Another account's operation filled the wallet's open order (listed or not).
    if ((op && op.source_account !== address) || (!op && opsComplete)) return { text: `${text}${where} through an open order`, rule: "trade-open-order" };
    return { text: `${text}${where}`, rule: "trade" };
  }

  function claim(op, row) {
    const amount = words(row);
    const mine = created.get(op.balance_id);
    if (mine) {
      const d = said(mine);
      const on = fmtDate(mine.created_at);
      if (d.rule === "lock") return { text: `Got back ${amount} locked on ${on}`, rule: "claim-lock" };
      return { text: `Claimed back ${amount} this wallet set aside on ${on}`, rule: "claim-own" };
    }
    const from = sentBy.get(op.balance_id);
    if (from) return { text: `Claimed ${amount} that ${short(from)} sent`, rule: "claim-from" };
    return { text: `Claimed ${amount} from a pending payment`, rule: "claim" };
  }

  function leg(e, op, row) {
    const incoming = !row.amount.startsWith("-");
    if (e.type === "trade" || e.type === "liquidity_pool_trade") return trade(e, op, row);
    if (e.type === "liquidity_pool_revoked") {
      return { text: `Gave up ${words(row)} when an issuer stopped this wallet holding one of the pool's assets; the pool's assets became pending payments`, rule: "pool-revoked" };
    }
    if (!op) {
      // Another account's operation, or Horizon couldn't list the wallet's:
      // what moved, no more.
      return { text: `${incoming ? "Received" : "Sent"} ${words(row)}`, rule: "plain" };
    }
    if (op.type === "claim_claimable_balance" && incoming && (op.claimant === address || op.source_account === address)) return claim(op, row);
    if (op.type === "account_merge") {
      if (op.account === address) return { text: `Closed this wallet and moved its ${words(row)} to ${short(op.into)}`, rule: "merge-out" };
      if (op.into === address) return { text: `${short(op.account)} closed its wallet and moved its ${words(row)} here`, rule: "merge-in" };
    }
    if (op.type === "invoke_host_function") {
      const b = blendLeg(op, row, base);
      if (b) return { text: withAmount(b.text, row), rule: b.rule };
      const d = said(op);
      // Another wallet's call: its total says little of this wallet's rows.
      if (op.source_account !== address && !says(d.text, words(row))) {
        return { text: `In another wallet's smart contract call, this wallet ${incoming ? "received" : "sent"} ${words(row)}`, rule: "other-call-row" };
      }
      return { text: withAmount(d.text, row), rule: d.rule };
    }
    const d = said(op);
    return { text: withAmount(d.text, row), rule: d.rule };
  }

  function fee(tx, row) {
    const amount = words(row);
    const forOther = tx.fee_account && tx.source_account && tx.source_account !== address ? ` for ${short(tx.source_account)}'s transaction` : "";
    const failed = tx.successful === false ? (forOther ? ", which failed" : " for a transaction that failed") : "";
    return { text: `Paid a network fee of ${amount}${forOther}${failed}`, rule: "fee" };
  }

  return { leg, fee };
}

module.exports = { rowDescriber, withAmount, says };
