/**
 * Look-alike addresses in a wallet's history (address poisoning).
 *
 * After a wallet pays someone, look-alike accounts send it tiny amounts from
 * addresses that share the characters wallets display: on 2026-11-19 a
 * wallet paid 10,000 XLM to GA5XIG…4GGKTM, and the same day GA5XJK…VPGKTM
 * and GA5X7H…J3GKTM sent it 0.001 and 0.0001 XLM, five times each. The
 * sender hopes the owner copies its address from the history next time.
 *
 * Two different addresses look alike here when they share their last 4
 * characters, or their first 5. Every address starts with G and its second
 * character is one of A–D, so by chance two addresses share the last 4
 * about once in a million pairs, and the first 5 about 8 in a million.
 *
 * An operation is marked when its counterparty looks like a different
 * address this wallet paid (a payment or path payment it sent, or an account
 * it funded) among the operations read. A look-alike of someone else isn't
 * marked; nor is anything that only resembles an address paid further back.
 */

function isLookalike(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a === b) return false;
  return a.slice(-4) === b.slice(-4) || a.slice(0, 5) === b.slice(0, 5);
}

const PAYMENTS = new Set(["payment", "path_payment_strict_receive", "path_payment_strict_send"]);

/** The other account in an operation, and whether this wallet paid it; null if none. */
function counterparty(op, address) {
  if (PAYMENTS.has(op.type)) {
    if (op.from === address && op.to && op.to !== address) return { account: op.to, paid: true };
    if (op.to === address && op.from && op.from !== address) return { account: op.from, paid: false };
    return null;
  }
  if (op.type === "create_account") {
    if (op.funder === address && op.account !== address) return { account: op.account, paid: true };
    if (op.account === address && op.funder) return { account: op.funder, paid: false };
  }
  return null;
}

/**
 * Map of operation id -> the paid address its counterparty looks like, for
 * the operations given (Horizon operation records, newest first). Where a
 * counterparty looks like several, the most recently paid.
 */
function lookalikes(ops, address) {
  const paid = []; // most recent first, each once
  const seen = new Set();
  for (const op of ops) {
    const c = counterparty(op, address);
    if (c && c.paid && !seen.has(c.account)) { seen.add(c.account); paid.push(c.account); }
  }
  const marks = new Map();
  if (paid.length === 0) return marks;
  const of = new Map(); // counterparty -> the paid address it looks like (or null)
  for (const op of ops) {
    const c = counterparty(op, address);
    if (!c) continue;
    if (!of.has(c.account)) of.set(c.account, paid.find((p) => isLookalike(c.account, p)) || null);
    const match = of.get(c.account);
    if (match) marks.set(op.id, match);
  }
  return marks;
}

module.exports = { isLookalike, counterparty, lookalikes };
