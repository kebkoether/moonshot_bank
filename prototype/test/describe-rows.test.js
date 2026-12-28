// The history file's description column (lib/describe-row.js): one plain
// sentence for each row, from the operation's sentence (lib/describe.js) or,
// where a row says more than its operation can, its own.
//
// test/fixtures/describe-rows.json holds 30 real mainnet transactions from
// public wallets (December 2026), one for each rule: Horizon's effects and
// operations as they came, the transaction's own fields the export reads,
// and anything a sentence depends on outside the transaction (a claimed
// balance's creation, the payment a look-alike imitates). Each row's
// sentence is the one the whole history gave.

const test = require("node:test");
const assert = require("node:assert/strict");
const { Keypair, Asset, Networks, nativeToScVal, Address, StrKey, xdr } = require("@stellar/stellar-sdk");

const H = require("../lib/history-export");
const { _all: KNOWN_CONTRACTS } = require("../lib/known-contracts");
const { says, withAmount } = require("../lib/describe-row");
const cases = require("./fixtures/describe-rows.json");

const ME = Keypair.random().publicKey();
const OTHER = Keypair.random().publicKey();
const PAID = Keypair.random().publicKey();
const short = (a) => `${a.slice(0, 6)}...${a.slice(-4)}`;
const USDC_ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const USDC = { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC_ISSUER };
const FIXED_POOL = "CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD";

test("30 real transactions: each row's sentence and rule", () => {
  assert.equal(cases.length, 30);
  assert.equal(new Set(cases.map((c) => c.rule)).size, 30, "one for each rule");
  for (const c of cases) {
    const rows = H.buildRows(c.address, c, 0n, { dustBelowXLM: 0.01 })
      .filter((r) => r.transaction_hash === c.transaction_hash || r.type === "network fee" && r.transaction_hash === c.transaction_hash);
    assert.deepEqual(rows.map((r) => ({ amount: r.amount, asset: r.asset, description: r.description, rule: r.description_rule })), c.rows, c.rule);
  }
});

// ── Made-up histories, for what the samples don't have ──────────────────────

/** A history of transactions: tx({ ops: [{ op, effects }], ... }) adds one. */
function history() {
  const h = { effects: [], operations: [], transactions: [] };
  let ledger = 60_000_000n;
  h.tx = ({ feeAccount = ME, source = ME, fee = 100, successful = true, ops = [] } = {}) => {
    ledger += 1n;
    const txId = ledger << 32n | 1n << 12n;
    const created_at = new Date(Date.UTC(2026, 11, 1) + Number(ledger - 60_000_000n) * 60_000).toISOString().replace(".000", "");
    const hash = txId.toString(16).padStart(64, "0");
    h.transactions.push({ id: hash, hash, paging_token: String(txId), created_at, source_account: source, fee_account: feeAccount, fee_charged: String(fee), successful });
    ops.forEach(({ op, effects = [] }, i) => {
      const opId = String(txId + BigInt(i + 1));
      if (op) h.operations.push({ id: opId, paging_token: opId, transaction_hash: hash, created_at, source_account: source, ...op });
      effects.forEach((e, j) => h.effects.push({ paging_token: `${opId}-${j + 1}`, account: ME, created_at, ...e }));
    });
    return hash;
  };
  h.rows = (opts) => H.buildRows(ME, h, 0n, { dustBelowXLM: 0.01, ...opts });
  h.said = (hash, opts) => h.rows(opts).filter((r) => r.transaction_hash === hash).map((r) => [r.amount, r.asset, r.description, r.description_rule]);
  return h;
}

test("network fees: a failed transaction's, and one paid for another account", () => {
  const h = history();
  const failed = h.tx({ successful: false, fee: 500 });
  const forOther = h.tx({ source: OTHER, fee: 300 });
  const both = h.tx({ source: OTHER, fee: 200, successful: false });
  assert.deepEqual(h.said(failed), [["-0.0000500", "XLM", "Paid a network fee of 0.00005 XLM for a transaction that failed", "fee"]]);
  assert.deepEqual(h.said(forOther), [["-0.0000300", "XLM", `Paid a network fee of 0.00003 XLM for ${short(OTHER)}'s transaction`, "fee"]]);
  assert.deepEqual(h.said(both), [["-0.0000200", "XLM", `Paid a network fee of 0.00002 XLM for ${short(OTHER)}'s transaction, which failed`, "fee"]]);
});

test("wallet closures say how much moved", () => {
  const h = history();
  const out = h.tx({ ops: [{ op: { type: "account_merge", account: ME, into: OTHER }, effects: [{ type: "account_debited", asset_type: "native", amount: "12.5000000" }] }] });
  assert.deepEqual(h.said(out)[1], ["-12.5000000", "XLM", `Closed this wallet and moved its 12.5 XLM to ${short(OTHER)}`, "merge-out"]);
  const inc = h.tx({ source: OTHER, feeAccount: OTHER, ops: [{ op: { type: "account_merge", account: OTHER, into: ME }, effects: [{ type: "account_credited", asset_type: "native", amount: "3.0000000" }] }] });
  assert.deepEqual(h.said(inc), [["3.0000000", "XLM", `${short(OTHER)} closed its wallet and moved its 3 XLM here`, "merge-in"]]);
});

test("claims: the wallet's own set-aside taken back, a lock's return, a sender, and a balance of unknown origin", () => {
  const h = history();
  const put = (id, predicate) => h.tx({
    ops: [{
      op: { type: "create_claimable_balance", asset: `USDC:${USDC_ISSUER}`, amount: "5.0000000", claimants: [{ destination: ME, predicate }] },
      effects: [{ type: "claimable_balance_created", balance_id: id, ...USDC, amount: "5.0000000" }, { type: "account_debited", ...USDC, amount: "5.0000000" }],
    }],
  });
  put("b-set-aside", { unconditional: true });
  put("b-lock", { not: { abs_before: "2027-06-01T00:00:00Z" } });
  const claim = (id) => h.tx({ ops: [{ op: { type: "claim_claimable_balance", balance_id: id, claimant: ME }, effects: [{ type: "claimable_balance_claimed", balance_id: id }, { type: "account_credited", ...USDC, amount: "5.0000000" }] }] });
  const back = claim("b-set-aside");
  const unlocked = claim("b-lock");
  // Another wallet's, for this one to claim: its claimant_created effect names it.
  h.tx({ source: OTHER, feeAccount: OTHER, ops: [{ op: { type: "create_claimable_balance", asset: "native", amount: "2.0000000", claimants: [{ destination: ME, predicate: { unconditional: true } }] }, effects: [{ type: "claimable_balance_claimant_created", balance_id: "b-other", asset: "native", amount: "2.0000000" }] }] });
  const theirs = h.tx({ ops: [{ op: { type: "claim_claimable_balance", balance_id: "b-other", claimant: ME }, effects: [{ type: "account_credited", asset_type: "native", amount: "2.0000000" }] }] });
  const unknown = h.tx({ ops: [{ op: { type: "claim_claimable_balance", balance_id: "b-old", claimant: ME }, effects: [{ type: "account_credited", asset_type: "native", amount: "1.0000000" }] }] });
  assert.deepEqual(h.said(back)[1].slice(2), ["Claimed back 5 USDC this wallet set aside on Dec 1, 2026", "claim-own"]);
  assert.match(h.said(unlocked)[1][2], /^Got back 5 USDC locked on Dec 1, 2026$/);
  assert.deepEqual(h.said(theirs)[1].slice(2), [`Claimed 2 XLM that ${short(OTHER)} sent`, "claim-from"]);
  assert.deepEqual(h.said(unknown)[1].slice(2), ["Claimed 1 XLM from a pending payment", "claim"]);
});

test("trades: the wallet's own order as placed or updated, another account's taking it, a pool, and unread operations", () => {
  const h = history();
  const sellOffer = (offer_id) => ({ type: "manage_sell_offer", offer_id, amount: "10.0000000", price: "0.1200000", selling_asset_type: "native", buying_asset_type: "credit_alphanum4", buying_asset_code: "USDC", buying_asset_issuer: USDC_ISSUER });
  const fill = { type: "trade", seller: OTHER, offer_id: "77", sold_asset_type: "native", sold_amount: "10.0000000", bought_asset_type: "credit_alphanum4", bought_asset_code: "USDC", bought_asset_issuer: USDC_ISSUER, bought_amount: "1.2000000" };
  const placed = h.tx({ ops: [{ op: sellOffer("0"), effects: [fill] }] });
  const updated = h.tx({ ops: [{ op: sellOffer("77"), effects: [fill] }] });
  // Another account's offer crossed this wallet's open order: its operation, not the wallet's.
  const taken = h.tx({ source: OTHER, feeAccount: OTHER, ops: [{ op: { ...sellOffer("0"), selling_asset_type: "credit_alphanum4" }, effects: [fill] }] });
  // A sell order that crossed a pool: the pool bought the wallet's XLM.
  const pool = h.tx({ ops: [{ op: sellOffer("0"), effects: [{ type: "liquidity_pool_trade", liquidity_pool: { id: "p" }, sold: { asset: `USDC:${USDC_ISSUER}`, amount: "1.1900000" }, bought: { asset: "native", amount: "10.0000000" } }] }] });
  const unlisted = h.tx({ source: OTHER, feeAccount: OTHER, ops: [{ effects: [fill] }] });
  assert.deepEqual(h.said(placed).slice(1).map((r) => r[2]), Array(2).fill("Sold 10 XLM for 1.2 USDC as its order was placed"));
  assert.equal(h.said(updated)[1][2], "Sold 10 XLM for 1.2 USDC as its order was updated");
  assert.deepEqual(h.said(taken).map((r) => r.slice(2)), Array(2).fill(["Sold 10 XLM for 1.2 USDC through an open order", "trade-open-order"]));
  assert.deepEqual(h.said(pool).slice(1).map((r) => r.slice(0, 3)), [
    ["-10.0000000", "XLM", "Sold 10 XLM for 1.19 USDC in a liquidity pool as its order was placed"],
    ["1.1900000", "USDC", "Sold 10 XLM for 1.19 USDC in a liquidity pool as its order was placed"],
  ]);
  assert.equal(h.said(unlisted)[0][2], "Sold 10 XLM for 1.2 USDC through an open order", "another account's operation, not listed");
  // Horizon couldn't list the wallet's operations: no claim about whose order it was.
  assert.equal(h.said(unlisted, { opsComplete: false })[0][2], "Sold 10 XLM for 1.2 USDC");
});

test("a row with no operation: what moved, no more", () => {
  const h = history();
  const t = h.tx({ source: OTHER, feeAccount: OTHER, ops: [{ effects: [{ type: "account_credited", asset_type: "native", amount: "5.0000000" }] }] });
  assert.deepEqual(h.said(t, { opsComplete: false }), [["5.0000000", "XLM", "Received 5 XLM", "plain"]]);
});

test("pool shares an issuer revoked: what was given up, and where the pool's assets went", () => {
  const h = history();
  const t = h.tx({ source: USDC_ISSUER, feeAccount: USDC_ISSUER, ops: [{
    op: { type: "set_trust_line_flags", trustor: ME, asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC_ISSUER },
    effects: [{ type: "liquidity_pool_revoked", liquidity_pool: { id: "ab".repeat(32) }, shares_revoked: "2.5000000" }],
  }] });
  assert.deepEqual(h.said(t).map((r) => r.slice(2)), [[
    "Gave up 2.5 pool shares when an issuer stopped this wallet holding one of the pool's assets; the pool's assets became pending payments",
    "pool-revoked",
  ]]);
});

// A Blend submit as Horizon gives it: requests in the last parameter, transfers in the balance changes.
function blendSubmit(requests, transfers, source = ME, pool = FIXED_POOL) {
  const sac = (code, issuer) => (code === "XLM" ? Asset.native() : new Asset(code, issuer)).contractId(Networks.PUBLIC);
  const req = requests.map(([type, code, amount]) => xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("address"), val: new Address(sac(code, code === "XLM" ? null : USDC_ISSUER)).toScVal() }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("amount"), val: nativeToScVal(amount, { type: "i128" }) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("request_type"), val: nativeToScVal(type, { type: "u32" }) }),
  ]));
  return {
    type: "invoke_host_function", source_account: source, function: "HostFunctionTypeHostFunctionTypeInvokeContract",
    parameters: [
      { type: "Address", value: new Address(pool).toScVal().toXDR("base64") },
      { type: "Sym", value: xdr.ScVal.scvSymbol("submit").toXDR("base64") },
      ...[ME, ME, ME].map((a) => ({ type: "Address", value: new Address(a).toScVal().toXDR("base64") })),
      { type: "Vec", value: xdr.ScVal.scvVec(req).toXDR("base64") },
    ],
    asset_balance_changes: transfers.map(([from, to, amount, code]) => ({
      asset_type: code === "XLM" ? "native" : "credit_alphanum4", ...(code === "XLM" ? {} : { asset_code: code, asset_issuer: USDC_ISSUER }),
      type: "transfer", from, to, amount,
    })),
  };
}
const credit = (code, amount) => ({ type: "account_credited", ...(code === "XLM" ? { asset_type: "native" } : USDC), amount });
const debit = (code, amount) => ({ type: "account_debited", ...(code === "XLM" ? { asset_type: "native" } : USDC), amount });

test("Blend: each request on its own row; one asset in two requests, the call's sentence on both", () => {
  const h = history();
  // Repay USDC (with a refund) and withdraw XLM collateral: two requests, two assets.
  const two = h.tx({ ops: [{ op: blendSubmit([[5, "USDC", 1_000_000_000n], [3, "XLM", 500_000_000n]], [[ME, FIXED_POOL, "100.0000000", "USDC"], [FIXED_POOL, ME, "0.4000000", "USDC"], [FIXED_POOL, ME, "50.0000000", "XLM"]]),
    effects: [debit("USDC", "100.0000000"), credit("USDC", "0.4000000"), credit("XLM", "50.0000000")] }] });
  assert.deepEqual(h.said(two).slice(1).map((r) => r.slice(2)), [
    ["Repaid 99.6 USDC on Blend's Fixed pool (sent 100 USDC)", "blend-leg"],
    ["Repaid 99.6 USDC on Blend's Fixed pool (received 0.4 USDC)", "blend-leg"],
    ["Withdrew 50 XLM of collateral on Blend's Fixed pool", "blend-leg"],
  ]);
  // Repay and withdraw the same asset: the pool nets them, so the call's sentence, with each row's amount.
  const same = h.tx({ ops: [{ op: blendSubmit([[5, "USDC", 1_000_000_000n], [1, "USDC", 300_000_000n]], [[ME, FIXED_POOL, "70.0000000", "USDC"]]),
    effects: [debit("USDC", "70.0000000")] }] });
  assert.deepEqual(h.said(same)[1].slice(2), ["Repaid 100 USDC and withdrew 30 USDC on Blend's Fixed pool (sent 70 USDC)", "blend"]);
  // Another wallet's Blend call: not this wallet's requests.
  const theirs = h.tx({ source: OTHER, feeAccount: OTHER, ops: [{ op: blendSubmit([[5, "USDC", 1n], [3, "XLM", 1n]], [[FIXED_POOL, ME, "2.0000000", "XLM"], [FIXED_POOL, ME, "1.0000000", "USDC"]], OTHER),
    effects: [credit("XLM", "2.0000000"), credit("USDC", "1.0000000")] }] });
  assert.deepEqual(h.said(theirs).map((r) => r[3]), ["contract-received", "contract-received"]);
  // A pool Stellar Scope doesn't know: the same split, on "a lending pool".
  const POOL = StrKey.encodeContract(Buffer.alloc(32, 7));
  const unknown = h.tx({ ops: [{ op: blendSubmit([[5, "USDC", 1_000_000_000n], [3, "XLM", 500_000_000n]], [[ME, POOL, "100.0000000", "USDC"], [POOL, ME, "50.0000000", "XLM"]], ME, POOL),
    effects: [debit("USDC", "100.0000000"), credit("XLM", "50.0000000")] }] });
  assert.deepEqual(h.said(unknown).slice(1).map((r) => r.slice(2)), [
    ["Repaid 100 USDC on a lending pool", "blend-leg"],
    ["Withdrew 50 XLM of collateral on a lending pool", "blend-leg"],
  ]);
  // A known contract that isn't a Blend pool, called with the same shape: not split.
  const VAULT = [...KNOWN_CONTRACTS].find(([, k]) => k.kind === "vault")[0];
  const vault = h.tx({ ops: [{ op: blendSubmit([[5, "USDC", 1_000_000_000n], [3, "XLM", 500_000_000n]], [[ME, VAULT, "100.0000000", "USDC"], [VAULT, ME, "50.0000000", "XLM"]], ME, VAULT),
    effects: [debit("USDC", "100.0000000"), credit("XLM", "50.0000000")] }] });
  assert.ok(h.said(vault).slice(1).every((r) => r[3] !== "blend-leg" && r[3] !== "blend"), JSON.stringify(h.said(vault)));
});

test("another wallet's contract call: the row's own amount when the call's sentence doesn't say it", () => {
  const h = history();
  const call = (transfers) => ({
    type: "invoke_host_function", source_account: OTHER, function: "HostFunctionTypeHostFunctionTypeInvokeContract",
    parameters: [{ type: "Address", value: new Address(StrKey.encodeContract(Buffer.alloc(32, 9))).toScVal().toXDR("base64") }, { type: "Sym", value: xdr.ScVal.scvSymbol("settle").toXDR("base64") }],
    asset_balance_changes: transfers.map(([from, to, amount]) => ({ asset_type: "native", type: "transfer", from, to, amount })),
  });
  const mixed = h.tx({ source: OTHER, feeAccount: OTHER, ops: [{ op: call([[ME, OTHER, "3.0000000"], [OTHER, ME, "1.0000000"]]), effects: [debit("XLM", "3.0000000"), credit("XLM", "1.0000000")] }] });
  assert.deepEqual(h.said(mixed).map((r) => r.slice(2)), [
    ["In another wallet's smart contract call, this wallet sent 3 XLM", "other-call-row"],
    ["In another wallet's smart contract call, this wallet received 1 XLM", "other-call-row"],
  ]);
});

test("the tab's dust threshold and look-alike marks", async () => {
  const h = history();
  h.tx({ ops: [{ op: { type: "payment", from: ME, to: PAID, asset_type: "native", amount: "50.0000000" }, effects: [debit("XLM", "50.0000000")] }] });
  const LOOK = PAID.slice(0, 5) + Keypair.random().publicKey().slice(5, 52) + PAID.slice(-4);
  const tiny = h.tx({ source: OTHER, feeAccount: OTHER, ops: [{ op: { type: "payment", from: OTHER, to: ME, asset_type: "native", amount: "0.0050000" }, effects: [credit("XLM", "0.0050000")] }] });
  const look = h.tx({ source: LOOK, feeAccount: LOOK, ops: [{ op: { type: "payment", from: LOOK, to: ME, asset_type: "native", amount: "1.0000000" }, effects: [credit("XLM", "1.0000000")] }] });
  assert.equal(h.said(tiny)[0][3], "spam-dust");
  assert.equal(h.said(tiny, { dustBelowXLM: 0.001 })[0][3], "receive", "the threshold the server passes");
  // Through the export's reading too (readHistory → buildRows).
  const page = (kind, cursor) => (cursor ? [] : [...h[kind]].reverse());
  assert.deepEqual(h.said(look)[0].slice(2), [`Possible scam: 1 XLM from ${short(LOOK)}, a look-alike of ${short(PAID)}, an address you've paid`, "lookalike-in"]);
  const ruleOf = async (dustBelowXLM) => (await H.readHistory(ME, { page, dustBelowXLM })).rows.find((r) => r.transaction_hash === tiny).description_rule;
  assert.equal(await ruleOf(0.01), "spam-dust");
  assert.equal(await ruleOf(0.001), "receive");
});

test("an amount is added only when the sentence doesn't already say it, as a whole", () => {
  assert.ok(says("Sent 1 USDC", "1 USDC"));
  assert.ok(!says("Sent 21 USDC", "1 USDC"));
  assert.ok(!says("Sent 1.5 USDC", "5 USDC"));
  assert.ok(!says("Sent 5 USDCX", "5 USDC"));
  assert.ok(!says("Sent 1,005 USDC", "005 USDC"));
  const row = { amount: "-21.0000000", asset: "USDC", asset_id: USDC_ISSUER };
  assert.equal(withAmount("Used a smart contract and sent 1 USDC", { ...row, amount: "-1.0000000" }), "Used a smart contract and sent 1 USDC");
  assert.equal(withAmount("Used a smart contract and sent 1 USDC", row), "Used a smart contract and sent 1 USDC (sent 21 USDC)");
  assert.equal(withAmount("Added 1 XLM to the XLM/USDC pool", { amount: "0.3275601", asset: "pool shares", asset_id: "p" }), "Added 1 XLM to the XLM/USDC pool (received 0.328 pool shares)");
});
