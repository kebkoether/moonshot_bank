// One friendly sentence per operation (lib/describe.js): "Swapped 200 EURC
// for 215.48 USDC on Aquarius" for what the Transactions tab shows today as
// "Called swap_chained on CBQDHN...6QUK".
//
// test/fixtures/describe-ops.json holds one real mainnet operation for each
// rule (public wallets, Horizon's records as they came, December 2026), with
// the sentence it gets.

const test = require("node:test");
const assert = require("node:assert/strict");
const { Keypair, Asset, Networks, nativeToScVal, Address, StrKey, xdr } = require("@stellar/stellar-sdk");

const { describe, fmtAmount, fmtPrice, assetLabel } = require("../lib/describe");
const { knownContract, KALE_FARM } = require("../lib/known-contracts");
const fixtures = require("./fixtures/describe-ops.json");

const ME = Keypair.random().publicKey();
const OTHER = Keypair.random().publicKey();
const USDC_ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const FIXED_POOL = "CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD";
const AQUARIUS_ROUTER = "CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK";
const UNKNOWN = StrKey.encodeContract(Buffer.alloc(32, 7)); // a contract no one lists
const short = (a) => `${a.slice(0, 6)}...${a.slice(-4)}`;

const said = (op, ctx = {}) => describe({ created_at: "2026-12-01T00:00:00Z", source_account: ME, ...op }, { address: ME, ...ctx });

// An invoke_host_function record as Horizon gives it.
function call(contract, fn, args = [], transfers = [], source = ME) {
  const param = (v) => ({ type: "x", value: v.toXDR("base64") });
  return {
    type: "invoke_host_function",
    source_account: source,
    function: "HostFunctionTypeHostFunctionTypeInvokeContract",
    parameters: [
      { type: "Address", value: new Address(contract).toScVal().toXDR("base64") },
      { type: "Sym", value: xdr.ScVal.scvSymbol(fn).toXDR("base64") },
      ...args.map(param),
    ],
    asset_balance_changes: transfers.map(([from, to, amount, code = "USDC", issuer = USDC_ISSUER]) => ({
      asset_type: code === "XLM" ? "native" : "credit_alphanum4",
      ...(code === "XLM" ? {} : { asset_code: code, asset_issuer: issuer }),
      type: "transfer", from, to, amount,
    })),
  };
}

// Blend's submit requests: Vec<{ address, amount, request_type }>.
const blendRequests = (reqs) => xdr.ScVal.scvVec(reqs.map(([type, asset, amount]) => xdr.ScVal.scvMap([
  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("address"), val: new Address(asset).toScVal() }),
  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("amount"), val: nativeToScVal(BigInt(amount), { type: "i128" }) }),
  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("request_type"), val: xdr.ScVal.scvU32(type) }),
])));

const USDC_SAC = new Asset("USDC", USDC_ISSUER).contractId(Networks.PUBLIC);
const XLM_SAC = Asset.native().contractId(Networks.PUBLIC);

test("real operations: one per rule, each with its sentence", () => {
  const rules = new Set();
  for (const f of fixtures) {
    const d = describe(f.op, { address: f.address, lookalikeOf: f.lookalikeOf, dustBelowXLM: 0.01 });
    assert.equal(d.text, f.expected.text, `${f.rule} (${f.op.id})`);
    assert.equal(d.protocol, f.expected.protocol, f.rule);
    assert.equal(d.rule, f.rule, f.op.id);
    rules.add(d.rule);
  }
  assert.ok(rules.size >= 40, `${rules.size} rules covered`);
});

test("payments: sent, received, dust and look-alikes", () => {
  const pay = (from, to, amount, extra = {}) => said({ type: "payment", from, to, amount, asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC_ISSUER, ...extra });
  assert.equal(pay(ME, OTHER, "50.0000000").text, `Sent 50 USDC to ${short(OTHER)}`);
  assert.equal(pay(OTHER, ME, "1200.5000000").text, `Received 1,200.5 USDC from ${short(OTHER)}`);
  assert.equal(pay(ME, ME, "1.0000000").rule, "send-self");
  const xlm = { asset_type: "native", asset_code: undefined, asset_issuer: undefined };
  // Dust: incoming XLM under the tab's threshold, from someone else.
  assert.equal(pay(OTHER, ME, "0.0000001", xlm).rule, "spam-dust");
  assert.match(pay(OTHER, ME, "0.0000001", xlm).text, /^Possible spam: a tiny payment of 0\.0000001 XLM from /);
  assert.equal(pay(OTHER, ME, "0.0100000", xlm).rule, "receive");
  assert.equal(pay(OTHER, ME, "0.0050000", { ...xlm, source_account: OTHER }).rule, "spam-dust");
  assert.equal(said({ type: "payment", from: OTHER, to: ME, amount: "0.5000000", asset_type: "native" }, { dustBelowXLM: 1 }).rule, "spam-dust");
  // A look-alike sender, and a payment to a look-alike.
  const PAID = "GAL2IMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA2QBH";
  assert.doesNotMatch(pay(OTHER, ME, "5.0000000").text, /spam/);
  const d = said({ type: "payment", from: OTHER, to: ME, amount: "5.0000000", asset_type: "native" }, { lookalikeOf: PAID });
  assert.equal(d.rule, "lookalike-in");
  assert.match(d.text, /^Possible scam: 5 XLM from .*, a look-alike of GAL2IM\.\.\.2QBH, an address you've paid$/);
  const out = said({ type: "payment", from: ME, to: OTHER, amount: "5.0000000", asset_type: "native" }, { lookalikeOf: PAID });
  assert.equal(out.rule, "lookalike-out");
  assert.match(out.text, /^Sent 5 XLM to .*\. Check this address: it looks like GAL2IM\.\.\.2QBH, which you've also paid$/);
});

test("swaps, path payments and offers", () => {
  const pp = { type: "path_payment_strict_send", amount: "215.4800000", asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC_ISSUER, source_amount: "200.0000000", source_asset_type: "native" };
  assert.equal(said({ ...pp, from: ME, to: ME }).text, "Swapped 200 XLM for 215.48 USDC");
  assert.match(said({ ...pp, from: ME, to: OTHER }).text, /^Sent 215\.48 USDC to .+, paying with 200 XLM$/);
  assert.match(said({ ...pp, from: OTHER, to: ME, source_account: OTHER }).text, /^Received 215\.48 USDC from /);
  const offer = { selling_asset_type: "native", buying_asset_type: "credit_alphanum4", buying_asset_code: "USDC", buying_asset_issuer: USDC_ISSUER };
  assert.equal(said({ type: "manage_sell_offer", ...offer, amount: "1000.0000000", price: "0.1225000", offer_id: "0" }).text,
    "Placed an order to sell 1,000 XLM for USDC at 0.1225 USDC each");
  assert.equal(said({ type: "manage_sell_offer", ...offer, amount: "0.0000000", price: "0.1225000", offer_id: "123" }).text,
    "Cancelled an order to sell XLM for USDC");
  assert.equal(said({ type: "manage_buy_offer", ...offer, amount: "500.0000000", price: "8.1632653", offer_id: "0" }).text,
    "Placed an order to buy 500 USDC with XLM at 8.163 XLM each");
  assert.equal(said({ type: "manage_buy_offer", ...offer, amount: "500.0000000", price: "8.1632653", offer_id: "77" }).rule, "offer-change");
  assert.equal(said({ type: "create_passive_sell_offer", ...offer, amount: "10.0000000", price: "0.1300000" }).rule, "offer-new");
});

test("Blend: each request in the call, with what moved", () => {
  const reqs = blendRequests([[2, USDC_SAC, "10000000000"], [4, XLM_SAC, "5000000000"]]);
  const d = said(call(FIXED_POOL, "submit", [new Address(ME).toScVal(), new Address(ME).toScVal(), new Address(ME).toScVal(), reqs],
    [[ME, FIXED_POOL, "1000.0000000"], [FIXED_POOL, ME, "500.0000000", "XLM"]]));
  assert.equal(d.text, "Added 1,000 USDC as collateral and borrowed 500 XLM on Blend's Fixed pool");
  assert.equal(d.protocol, "Blend");
  // Lend, withdraw, repay; and the request's amount when the pool nets two requests.
  const net = said(call(FIXED_POOL, "submit", [new Address(ME).toScVal(), new Address(ME).toScVal(), new Address(ME).toScVal(),
    blendRequests([[5, USDC_SAC, "11735177997"], [3, USDC_SAC, "11735177997"]])], [[FIXED_POOL, ME, "1.1723357"]]));
  assert.equal(net.text, "Repaid 1,173.52 USDC and withdrew 1,173.52 USDC of collateral on Blend's Fixed pool");
  // "Withdraw everything" asks for a huge amount: no amount then.
  const all = said(call(FIXED_POOL, "submit", [new Address(ME).toScVal(), new Address(ME).toScVal(), new Address(ME).toScVal(),
    blendRequests([[1, USDC_SAC, (2n ** 100n).toString()], [3, USDC_SAC, (2n ** 100n).toString()]])], []));
  assert.equal(all.text, "Withdrew USDC and withdrew USDC of collateral on Blend's Fixed pool");
  // A pool Stellar Scope doesn't list, with Blend's request shape.
  const other = said(call(UNKNOWN, "submit", [new Address(ME).toScVal(), new Address(ME).toScVal(), new Address(ME).toScVal(),
    blendRequests([[0, USDC_SAC, "10000000000"]])], [[ME, UNKNOWN, "1000.0000000"]]));
  assert.equal(other.rule, "blend-shape");
  assert.equal(other.text, "Lent 1,000 USDC on a lending pool");
  // Rewards, and a function with no sentence of its own.
  assert.equal(said(call(FIXED_POOL, "claim", [], [[FIXED_POOL, ME, "12.5000000", "BLND", "GDJEHTBE6ZHUXSWFI642DCGLUOECLHPF3KSXHPXTSTJ7E3JF6MQ5EZYY"]])).text,
    "Claimed 12.5 BLND in rewards on Blend's Fixed pool");
  const gulp = said(call(FIXED_POOL, "gulp"));
  assert.equal(gulp.rule, "fallback-known");
  assert.equal(gulp.text, "Used Blend's Fixed pool");
});

test("AMMs, vaults, the KALE farm and unknown contracts", () => {
  const swap = said(call(AQUARIUS_ROUTER, "swap_chained", [], [[ME, AQUARIUS_ROUTER, "200.0000000", "EURC", "GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2"], [AQUARIUS_ROUTER, ME, "215.4800000"]]));
  assert.equal(swap.text, "Swapped 200 EURC for 215.48 USDC on Aquarius");
  assert.equal(said(call(AQUARIUS_ROUTER, "withdraw", [], [[AQUARIUS_ROUTER, ME, "10.0000000"], [AQUARIUS_ROUTER, ME, "80.0000000", "XLM"]])).text,
    "Withdrew 10 USDC and 80 XLM from a pool on Aquarius");
  const SENTORA_XLM = "CA54LVHMAY7HGLMVPN4W72XJB4OGKVZBZX26FWN6JD4P3HJFWQUQEHJO";
  assert.equal(said(call(SENTORA_XLM, "deposit", [], [[ME, SENTORA_XLM, "100.0000000", "XLM"]])).text, "Deposited 100 XLM into the Sentora XLM Vault");
  assert.equal(said(call(KALE_FARM, "harvest", [], [[null, ME, "0.1615683", "KALE", "GBDVX4VELCDSQ54KQJYTNHXAHFLBCA77ZY2USQBM4CSHTTV7DME7KALE"]])).text,
    "Harvested 0.162 KALE on the KALE farm");
  // Unknown contracts: the function's name and what moved, when they agree.
  assert.equal(said(call(UNKNOWN, "swap_exact_in", [], [[ME, UNKNOWN, "99.3100000"], [UNKNOWN, ME, "812.5000000", "XLM"]])).rule, "swap-by-name");
  assert.equal(said(call(UNKNOWN, "deposit_position", [], [[ME, UNKNOWN, "5.0000000"]])).text, "Deposited 5 USDC into a smart contract");
  assert.equal(said(call(UNKNOWN, "deposit_for_burn", [], [[ME, UNKNOWN, "70.0000000"]])).rule, "fallback-contract");
  assert.equal(said(call(UNKNOWN, "withdraw", [], [[UNKNOWN, ME, "5.0000000"]])).rule, "withdraw-by-name");
  assert.equal(said(call(UNKNOWN, "swap", [], [[ME, UNKNOWN, "5.0000000"]])).text, "Used a smart contract and sent 5 USDC");
  assert.equal(said(call(UNKNOWN, "transfer", [], [[ME, OTHER, "5.0000000"]])).rule, "token-transfer");
  assert.equal(said(call(UNKNOWN, "transfer", [], [[ME, OTHER, "5.0000000"], [OTHER, ME, "1.0000000", "XLM"]])).rule, "fallback-contract");
  // Someone else's call.
  assert.equal(said(call(UNKNOWN, "r", [], [], OTHER)).rule, "other-call");
  assert.equal(said(call(UNKNOWN, "r", [], [[ME, UNKNOWN, "1.0000000"], [UNKNOWN, ME, "1.0000000"]], OTHER)).text,
    "In another wallet's smart contract call, this wallet sent tokens and got the same back");
  assert.equal(said(call(UNKNOWN, "pay", [], [[UNKNOWN, ME, "1.0000000"]], OTHER)).rule, "contract-received");
});

test("claimable balances, accounts, trust and the rest", () => {
  const lock = said({
    type: "create_claimable_balance", asset: "AQUA:GBNZILSTVQZ4R7IKQDGHYGY2QXL5QOFJYQMXPKWRRM5PAV7Y4M67AQUA", amount: "1000000.0000000",
    claimants: [{ destination: ME, predicate: { not: { abs_before: "2027-03-01T00:00:00Z", abs_before_epoch: "1803859200" } } }],
  });
  assert.equal(lock.text, "Locked 1,000,000 AQUA until Mar 1, 2027");
  // The lock as it was when made, even once its date has passed.
  const old = said({
    type: "create_claimable_balance", created_at: "2025-01-01T00:00:00Z", asset: "native", amount: "10.0000000",
    claimants: [{ destination: ME, predicate: { not: { abs_before: "2025-06-01T00:00:00Z", abs_before_epoch: "1748736000" } } }],
  });
  assert.equal(old.text, "Locked 10 XLM until Jun 1, 2025");
  assert.match(said({ type: "create_claimable_balance", asset: "native", amount: "5.0000000", claimants: [{ destination: OTHER, predicate: { unconditional: true } }, { destination: ME, predicate: { unconditional: true } }] }).text,
    /^Sent 5 XLM for .+ to claim$/);
  assert.equal(said({ type: "create_claimable_balance", source_account: OTHER, asset: "native", amount: "5.0000000", claimants: [{ destination: ME, predicate: { unconditional: true } }] }).rule, "set-aside-for-you");
  assert.equal(said({ type: "claim_claimable_balance", claimant: ME, balance_id: "00" }).text, "Claimed a pending payment");
  assert.equal(said({ type: "account_merge", account: ME, into: OTHER }).rule, "merge-out");
  assert.equal(said({ type: "create_account", funder: OTHER, account: ME, starting_balance: "5.0000000", source_account: OTHER }).rule, "opened");
  assert.equal(said({ type: "change_trust", asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC_ISSUER, limit: "922337203685.4775807" }).text, "Added USDC to this wallet's assets");
  assert.equal(said({ type: "change_trust", asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC_ISSUER, limit: "0.0000000" }).text, "Removed USDC from this wallet's assets");
  assert.equal(said({ type: "set_trust_line_flags", source_account: OTHER, asset_code: "ICE", trustor: ME }).rule, "permission");
  assert.equal(said({ type: "clawback", source_account: OTHER, from: ME, amount: "1.0000000", asset_code: "ICE" }).rule, "clawback");
  assert.equal(said({ type: "manage_data", name: "config", value: "AQ==" }).text, 'Saved "config" in this wallet\'s data');
  assert.equal(said({ type: "begin_sponsoring_future_reserves", sponsored_id: OTHER }).rule, "sponsor");
  assert.equal(said({ type: "set_options" }).rule, "settings");
  assert.equal(said({ type: "something_new" }).rule, "fallback-op");
});

test("plain, friendly words: no Stellar jargon, no contract ids, nothing missing, short", () => {
  const texts = fixtures.map((f) => describe(f.op, { address: f.address, lookalikeOf: f.lookalikeOf }).text);
  for (const t of texts) {
    assert.doesNotMatch(t, /invoke|host function|path payment|claimable balance|trustline|manage_|liquidity_pool|create_account|account_merge|change_trust|\baccount\b|\boffer\b|\breserves?\b/i, t);
    assert.doesNotMatch(t, /contract [CG][A-Z0-9]{5}\.\.\./, t);
    assert.doesNotMatch(t, /undefined|null|NaN|\[object/, t);
    assert.ok(t.split(/\s+/).length <= 25, t);
  }
});

test("amounts and prices are rounded to read easily", () => {
  assert.equal(fmtAmount("1234.5600000"), "1,234.56");
  assert.equal(fmtAmount("1000000.0000000"), "1,000,000");
  assert.equal(fmtAmount("520215989.8649999"), "520,215,989.86");
  assert.equal(fmtAmount("1.0050000"), "1.01");
  assert.equal(fmtAmount("0.0000100"), "0.00001");
  assert.equal(fmtAmount("0.0000001"), "0.0000001");
  // Below 1: 3 significant digits.
  assert.equal(fmtAmount("0.0058829"), "0.00588");
  assert.equal(fmtAmount("0.1904493"), "0.19");
  assert.equal(fmtAmount("0.9999995"), "1");
  assert.equal(fmtAmount("0.0009995"), "0.001");
  // Prices: 4 significant digits.
  assert.equal(fmtPrice("0.0072371"), "0.007237");
  assert.equal(fmtPrice("12.3456789"), "12.35");
  assert.equal(fmtPrice("1234.5678900"), "1,235");
});

test("an asset named like a better-known one shows its issuer", () => {
  assert.equal(assetLabel("USDC", USDC_ISSUER), "USDC");
  assert.match(assetLabel("USDC", OTHER), /^USDC \(issuer G.{5}\.\.\..{4}\)$/);
  assert.match(assetLabel("XLM", OTHER), /^XLM \(issuer /);
  assert.equal(assetLabel("NOTKNOWN", OTHER), "NOTKNOWN");
});

test("known contracts come from the adapters' own lists", () => {
  assert.deepEqual(knownContract(FIXED_POOL), { protocol: "Blend", kind: "blend-pool", name: "Fixed Pool V2" });
  assert.equal(knownContract(AQUARIUS_ROUTER).protocol, "Aquarius");
  assert.equal(knownContract("CAG5LRYQ5JVEUI5TEID72EYOVX44TTUJT5BQR2J6J77FH65PCCFAJDDH").protocol, "Soroswap");
  assert.equal(knownContract("CALFCZ4TY2CLHDHNJWCZX6JKYGUPV7P3GNQ3UVABXNE5JCV2E774APUM").protocol, "Upshift");
  assert.equal(knownContract("CAHEWHOPPDBQYFMAOLDOXXGUX2BCR7EXP4CWYCRY3NEAJB35YPZMMJFF").protocol, "Sentora");
  assert.equal(knownContract(KALE_FARM).kind, "kale-farm");
  assert.equal(knownContract(UNKNOWN), null);
});
