/**
 * Warnings for the transaction page (#/tx/<hash>): signs that a transaction
 * is spam or address poisoning. They come from the transaction itself and,
 * for look-alikes, from the latest operations of the wallets it pays and is
 * paid by.
 *
 * - dust: it sends XLM under the dust threshold (0.01 XLM, the Transactions
 *   tab's) to other wallets, as spammers do to get into wallets' histories.
 * - memo-link: its text memo holds a web address, a common way to phish.
 * - lookalike-in: a wallet pays another from an address that looks like
 *   (lib/lookalike.js: the same first 5 or last 4 characters) a different
 *   address the receiving wallet has paid. The sender hopes to be copied from
 *   that wallet's history next time it pays.
 * - lookalike-out: a wallet pays an address that looks like a different one
 *   it has paid before: worth checking it was the address meant.
 * - flagged: a wallet or contract in it that Stellar Expert's directory
 *   (lib/directory.js) marks malicious or unsafe.
 * - memo-missing: a payment with no memo to an account the directory marks
 *   memo-required (an exchange's shared deposit account): without the memo
 *   the exchange can't tell whose it is. Tiny payments aren't counted, nor
 *   payments from an account the directory marks as an exchange (its own
 *   moves).
 *
 * Look-alikes are checked only when the transaction pays at most
 * MAX_LOOKALIKE_WALLETS wallets (one history read each, plus the payers'):
 * a payout to many is flagged by its amounts if at all, and comparing many
 * payees with many past payees finds matches by chance.
 *
 * Claimable balances offered to other wallets aren't flagged: legitimate
 * ones arrive that way too (Aquarius's ICE, for one).
 */

const { isLookalike, counterparty } = require("./lookalike");
const { isFlagged } = require("./directory");

const MAX_LOOKALIKE_WALLETS = 5;

// A web address: with a scheme or www., or a name ending in a common
// top-level domain (so "INV.2024" and "john.doe" aren't addresses).
const TLDS = "com|net|org|io|app|xyz|co|me|info|biz|site|online|top|vip|link|click|finance|fi|cc|gg|to|ly|ru|cn|dev|ai|so|fun|pro|live|world|network|space|tech|club|shop|store|cash|money|exchange|trade|gift|win|claim|tk|pw|ws|su|in|us|uk|eu";
const LINK = new RegExp(`(?:https?://|www\\.)[^\\s]+|\\b(?:[a-z0-9-]+\\.)+(?:${TLDS})\\b(?:/[^\\s]*)?`, "i");

/** The web address in a text memo, or null. */
function memoLink(memoType, memo) {
  if (memoType !== "text" || typeof memo !== "string") return null;
  const m = memo.match(LINK);
  return m ? m[0] : null;
}

/** The transaction's payments between two different wallets: payments, path payments and new accounts' funding. */
function paymentsIn(ops) {
  const out = [];
  for (const op of ops) {
    if (op.type === "payment" || op.type === "path_payment_strict_send" || op.type === "path_payment_strict_receive") {
      const from = op.from || op.source_account;
      if (from && op.to && from !== op.to) out.push({ from, to: op.to, amount: op.amount, native: op.asset_type === "native" });
    } else if (op.type === "create_account") {
      const from = op.funder || op.source_account;
      if (from && op.account && from !== op.account) out.push({ from, to: op.account, amount: op.starting_balance, native: true });
    }
  }
  return out;
}

/** Whose latest operations the look-alike checks need: the payers and the paid, when there are few enough. */
function historiesNeeded(ops) {
  const pays = paymentsIn(ops);
  const paid = new Set(pays.map((p) => p.to));
  if (paid.size === 0 || paid.size > MAX_LOOKALIKE_WALLETS) return [];
  return [...new Set([...pays.map((p) => p.from), ...paid])];
}

/** The addresses a wallet paid in its operations (newest first), leaving out this transaction's own. */
function paidIn(records, account, hash) {
  const paid = [];
  for (const op of records) {
    if (op.transaction_hash === hash) continue;
    const c = counterparty(op, account);
    if (c && c.paid && !paid.includes(c.account)) paid.push(c.account);
  }
  return paid;
}

/**
 * { warnings, lookalikeCheck } for a transaction: tx is { hash, memoType,
 * memo, accounts, contracts } (the wallets and contracts it names), ops its
 * Horizon operation records, histories a Map of account -> its latest
 * operation records (null when they couldn't be read), directory a Map of
 * address -> its directory entry.
 * lookalikeCheck: "done", "failed" (a history couldn't be read: no look-alike
 * warning is given from it) or "none" (not checked: nobody paid, or too many).
 */
function txWarnings(tx, ops, { dustBelowXLM = 0.01, histories = new Map(), directory = new Map() } = {}) {
  const warnings = [];
  const pays = paymentsIn(ops);
  const seen = new Set();
  const add = (w, key) => { if (!seen.has(key)) { seen.add(key); warnings.push(w); } };

  for (const address of [...(tx.accounts || []), ...(tx.contracts || [])]) {
    const entry = directory.get(address);
    if (isFlagged(entry)) add({ kind: "flagged", address, name: entry.name, tags: entry.tags.filter((t) => t === "malicious" || t === "unsafe") }, `flagged:${address}`);
  }

  const dust = pays.filter((p) => p.native && parseFloat(p.amount) < dustBelowXLM);
  if (dust.length) {
    const wallets = [...new Set(dust.map((p) => p.to))];
    warnings.push({
      kind: "dust",
      payments: dust.length,
      wallets: wallets.length,
      to: wallets.length === 1 ? wallets[0] : null,
      amounts: [...new Set(dust.map((p) => p.amount))].slice(0, 3),
    });
  }

  const link = memoLink(tx.memoType, tx.memo);
  if (link) warnings.push({ kind: "memo-link", link });

  const noMemo = !tx.memoType || tx.memoType === "none" || tx.memo == null || tx.memo === "";
  for (const p of noMemo ? pays : []) {
    const entry = directory.get(p.to);
    const tiny = p.native && parseFloat(p.amount) < dustBelowXLM;
    const fromExchange = directory.has(p.from) && directory.get(p.from).tags.includes("exchange");
    if (entry && entry.tags.includes("memo-required") && !tiny && !fromExchange) add({ kind: "memo-missing", from: p.from, to: p.to, name: entry.name }, `memo:${p.from}:${p.to}`);
  }

  const needed = historiesNeeded(ops);
  let failed = false;
  for (const p of needed.length ? pays : []) {
    const toHistory = histories.get(p.to);
    const fromHistory = histories.get(p.from);
    if (toHistory === null || fromHistory === null || toHistory === undefined || fromHistory === undefined) failed = true;
    if (toHistory) {
      const paid = paidIn(toHistory, p.to, tx.hash);
      const like = paid.includes(p.from) ? null : paid.find((a) => isLookalike(p.from, a));
      if (like) add({ kind: "lookalike-in", from: p.from, to: p.to, lookalikeOf: like }, `in:${p.from}:${p.to}`);
    }
    if (fromHistory) {
      const paid = paidIn(fromHistory, p.from, tx.hash);
      const like = paid.includes(p.to) ? null : paid.find((a) => isLookalike(p.to, a));
      if (like) add({ kind: "lookalike-out", from: p.from, to: p.to, lookalikeOf: like }, `out:${p.from}:${p.to}`);
    }
  }
  return { warnings, lookalikeCheck: needed.length === 0 ? "none" : failed ? "failed" : "done" };
}

module.exports = { txWarnings, historiesNeeded, memoLink, paymentsIn, MAX_LOOKALIKE_WALLETS };
