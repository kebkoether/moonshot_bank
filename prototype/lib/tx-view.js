/**
 * One transaction, found by its hash, for the transaction page (#/tx/<hash>):
 * what the search box opens when it's given a hash instead of a wallet.
 *
 * txView(tx, ops, { recordOf, describeOp }) takes Horizon's transaction
 * record and its operations and returns:
 * - hash, ledger, createdAt, successful;
 * - sourceAccount, and feeAccount when another wallet paid the fee (a fee
 *   bump); feeCharged and maxFee (the most it offered) in XLM (7 decimals);
 * - memoType and memo: text and id as they are, hash and return memos as
 *   hex (Horizon sends those in base64); null when there's none;
 * - operations: each one's record (recordOf, the Transactions tab's
 *   historyRecord) with its source wallet and its sentence (describeOp,
 *   from that wallet's point of view): description, protocol,
 *   descriptionRule;
 * - accounts: every wallet (G…) the transaction names, the one that made
 *   it first, then the fee payer, then in order of appearance. Asset
 *   issuers are left out: they're part of an asset's name, not a party.
 * - balanceChanges: each wallet's balance changes, netted per asset, fee
 *   included (lib/tx-balances.js), when `effects` (Horizon's for the
 *   transaction) are given; else null.
 */

const { balanceChanges } = require("./tx-balances");

const ACCOUNT = /^G[A-Z2-7]{55}$/;
const HASH = /^[0-9a-f]{64}$/;

/** A transaction hash as Horizon names it (64 hex digits, lower case), or null. */
function txHash(input) {
  const h = String(input == null ? "" : input).trim().toLowerCase();
  return HASH.test(h) ? h : null;
}

/** Stroops (a whole-number string) as XLM with 7 decimals. */
function xlmFromStroops(stroops) {
  const s = BigInt(String(stroops || "0"));
  const sign = s < 0n ? "-" : "";
  const a = s < 0n ? -s : s;
  return `${sign}${a / 10_000_000n}.${String(a % 10_000_000n).padStart(7, "0")}`;
}

function memoOf(tx) {
  const type = tx.memo_type || "none";
  if (type === "none" || tx.memo == null) return { memoType: type, memo: null };
  if (type === "hash" || type === "return") return { memoType: type, memo: Buffer.from(String(tx.memo), "base64").toString("hex") };
  return { memoType: type, memo: String(tx.memo) };
}

/** Every G… address in an operation record, issuers left out, in field order; then those its contract call moved assets between. */
function accountsIn(op) {
  const found = [];
  for (const [key, value] of Object.entries(op)) {
    if (typeof value === "string" && ACCOUNT.test(value) && !/issuer$/.test(key)) found.push(value);
  }
  for (const change of op.asset_balance_changes || []) {
    for (const v of [change.from, change.to]) if (typeof v === "string" && ACCOUNT.test(v)) found.push(v);
  }
  return found;
}

function txView(tx, ops, { recordOf, describeOp, effects = null }) {
  const operations = ops.map((op) => {
    const source = op.source_account || tx.source_account;
    const d = describeOp(op, source);
    return { ...recordOf(op), source, description: d.text, protocol: d.protocol, descriptionRule: d.rule };
  });
  const feeAccount = tx.fee_account && tx.fee_account !== tx.source_account ? tx.fee_account : null;
  const accounts = [...new Set([tx.source_account, feeAccount, ...ops.flatMap(accountsIn)].filter((a) => a && ACCOUNT.test(a)))];
  return {
    hash: tx.hash,
    // The SDK renames the record's ledger number ledger_attr (ledger is a link there).
    ledger: typeof tx.ledger_attr === "number" ? tx.ledger_attr : typeof tx.ledger === "number" ? tx.ledger : null,
    createdAt: tx.created_at,
    successful: tx.successful !== false,
    sourceAccount: tx.source_account,
    feeAccount,
    feeCharged: xlmFromStroops(tx.fee_charged),
    // The most it offered to pay (a fee bump's, for one): the page shows the share charged.
    maxFee: tx.max_fee != null && /^\d+$/.test(String(tx.max_fee)) ? xlmFromStroops(tx.max_fee) : null,
    ...memoOf(tx),
    operationCount: tx.operation_count ?? operations.length,
    operations,
    accounts,
    balanceChanges: Array.isArray(effects) ? balanceChanges(tx, ops, effects) : null,
  };
}

module.exports = { txView, txHash, xlmFromStroops };
