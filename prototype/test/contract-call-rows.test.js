// Contract calls in the Transactions tab: the function, the contract, and what
// the wallet sent or received.
//
// The history route sent nothing for an invoke_host_function operation, so
// its row read "invoke host function" and nothing else. On mainnet that's
// much of a DeFi wallet's history: swaps through Aquarius's router
// (swap_chained), bridge deposits (deposit_for_burn), liquidations.

const { request } = require("./helpers");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { Keypair, Address, xdr, nativeToScVal } = require("@stellar/stellar-sdk");

const { contractCall } = require("../lib/contract-call");
const { app, __setTestDeps } = require("../server.js");

const INVOKE = "HostFunctionTypeHostFunctionTypeInvokeContract";
const target = (c) => ({ type: "Address", value: nativeToScVal(Address.fromString(c)).toXDR("base64") });
const sym = (s) => ({ type: "Sym", value: xdr.ScVal.scvSymbol(s).toXDR("base64") });

// A mainnet operation as Horizon serves it (2026-12-02): a liquidate_asset
// call that paid 2.35 USDC from a contract to an account.
const MAINNET_OP = {
  id: "282553017798299649",
  type: "invoke_host_function",
  created_at: "2026-12-02T14:18:40Z",
  transaction_hash: "57aaa6049062a2259c37285371e8b333d7a757d5cf64869470733a883c48bdb3",
  function: INVOKE,
  parameters: [
    { value: "AAAAEgAAAAGN0li40oVrYwRFGIib1pAgVY49gTpWCtjXW79cHTYmJw==", type: "Address" },
    { value: "AAAADwAAAA9saXF1aWRhdGVfYXNzZXQA", type: "Sym" },
    { value: "AAAAEgAAAAAAAAAANvtfZ+gQcaLJxiWzd8cLzDwQARYPyziiud12Pp7XE+M=", type: "Address" },
    { value: "AAAAAQ==", type: "" },
  ],
  asset_balance_changes: [{
    asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
    type: "transfer", from: "CATARPJKHGO6NR32MF2XIFESEVQRLFNOC4ZHZM5IQ3GSYYMDYZF2GJZ7", to: "GDW3AVFPQ7WUOUANUAPUMKXQYVYLZ4KIDGEEOKPNEVH6TALXP2TEE3GK", amount: "2.3500000",
  }],
};

test("contractCall: the contract, the function and the transfers, from Horizon's record", () => {
  assert.deepEqual(contractCall(MAINNET_OP), {
    hostFunction: "invoke",
    contractId: "CCG5EWFY2KCWWYYEIUMIRG6WSAQFLDR5QE5FMCWY25N36XA5GYTCPQWR",
    contractFunction: "liquidate_asset",
    transfers: [{
      type: "transfer", assetCode: "USDC", assetIssuer: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
      from: "CATARPJKHGO6NR32MF2XIFESEVQRLFNOC4ZHZM5IQ3GSYYMDYZF2GJZ7", to: "GDW3AVFPQ7WUOUANUAPUMKXQYVYLZ4KIDGEEOKPNEVH6TALXP2TEE3GK", amount: "2.3500000",
    }],
  });
  // XLM, and a mint (no from).
  const op = { function: INVOKE, parameters: [target(MAINNET_OP.asset_balance_changes[0].from), sym("deposit")],
    asset_balance_changes: [{ asset_type: "native", type: "transfer", from: "GA", to: "CB", amount: "1.0000000" }, { asset_type: "credit_alphanum12", asset_code: "BENJI", asset_issuer: "GX", type: "mint", to: "GA", amount: "5.0000000" }] };
  const r = contractCall(op);
  assert.equal(r.contractId, "CATARPJKHGO6NR32MF2XIFESEVQRLFNOC4ZHZM5IQ3GSYYMDYZF2GJZ7");
  assert.equal(r.contractFunction, "deposit");
  assert.deepEqual(r.transfers.map((t) => [t.type, t.assetCode, t.assetIssuer, t.from, t.to]), [["transfer", "XLM", null, "GA", "CB"], ["mint", "BENJI", "GX", null, "GA"]]);
});

test("contractCall: deployments, uploads, and records it can't read", () => {
  assert.equal(contractCall({ function: "HostFunctionTypeHostFunctionTypeCreateContract", parameters: [] }).hostFunction, "create");
  assert.equal(contractCall({ function: "HostFunctionTypeHostFunctionTypeCreateContractV2" }).hostFunction, "create");
  assert.equal(contractCall({ function: "HostFunctionTypeHostFunctionTypeUploadContractWasm" }).hostFunction, "upload");
  const none = { contractId: null, contractFunction: null, transfers: [] };
  for (const op of [
    { function: INVOKE },
    { function: INVOKE, parameters: [{ type: "Address", value: "not xdr" }, { type: "Sym", value: "!!" }], asset_balance_changes: null },
    // Arguments of the wrong kinds are not taken for the contract and function.
    { function: INVOKE, parameters: [sym("transfer"), target(MAINNET_OP.asset_balance_changes[0].from)] },
    { function: "SomethingNew", parameters: MAINNET_OP.parameters },
  ]) {
    const { hostFunction, ...rest } = contractCall(op);
    assert.deepEqual(rest, none, JSON.stringify(op));
    assert.equal(hostFunction, op.function === INVOKE ? "invoke" : null);
  }
});

// ── The route ───────────────────────────────────────────────────────────────

let ops = [];
__setTestDeps({
  getHorizon: () => ({
    operations: () => ({
      forAccount: () => {
        const b = { order: () => b, limit: () => b, cursor: () => b, call: async () => ({ records: ops }) };
        return b;
      },
    }),
  }),
});

test("the history route sends a contract call's fields, and only for contract calls", async () => {
  const me = "GDW3AVFPQ7WUOUANUAPUMKXQYVYLZ4KIDGEEOKPNEVH6TALXP2TEE3GK";
  ops = [
    { ...MAINNET_OP, paging_token: "2", source_account: Keypair.random().publicKey() },
    { id: "1", paging_token: "1", type: "change_trust", created_at: "2026-12-01T00:00:00Z", transaction_hash: "cd".repeat(32), source_account: me, asset_code: "USDC", asset_issuer: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN", limit: "922337203685.4775807" },
  ];
  const res = await request(app, "GET", `/api/v1/account/${me}/history?limit=30`);
  assert.equal(res.status, 200, res.raw);
  const [call, trust] = res.body.history;
  // Each record also has its sentence (lib/describe.js, test/describe.test.js).
  const { description, protocol, descriptionRule, ...fields } = call;
  assert.equal(typeof description, "string");
  assert.deepEqual({ ...fields, lookalikeOf: undefined }, {
    id: MAINNET_OP.id, type: "invoke_host_function", createdAt: MAINNET_OP.created_at, transactionHash: MAINNET_OP.transaction_hash,
    ...contractCall(MAINNET_OP), lookalikeOf: undefined,
  });
  assert.equal(trust.contractFunction, undefined);
  assert.equal(trust.transfers, undefined);
});

// ── The page ────────────────────────────────────────────────────────────────

const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
const escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const shortenAddr = (a) => (a ? a.slice(0, 6) + "..." + a.slice(-4) : "");
function pageFn() {
  const at = html.indexOf("function contractCallText(tx, me) {");
  assert.ok(at > 0, "the page has contractCallText");
  const src = html.slice(at);
  return new Function("escapeHtml", "shortenAddr", `${src.slice(0, src.indexOf("\n    }\n") + 6)}\nreturn contractCallText;`)(escapeHtml, shortenAddr);
}

test("a contract call's row: the function and contract, and what the wallet sent or received, netted per asset", () => {
  const text = pageFn();
  const ME = "GME", C = "CDEXKHTLPOOL0000000000000000000000000000000000000000AXIS";
  const call = (transfers, extra = {}) => ({ type: "invoke_host_function", hostFunction: "invoke", contractId: C, contractFunction: "swap_chained", transfers, ...extra });
  const t = (code, from, to, amount, issuer = "GI") => ({ type: "transfer", assetCode: code, assetIssuer: issuer, from, to, amount });

  // Aquarius's router on mainnet, 2026-12-02: 200 EURC in, 215.4794223 USDC out.
  assert.deepEqual(text(call([t("EURC", ME, "CPAIR", "200.0000000"), t("USDC", "CPAIR", ME, "215.4794223")]), ME), {
    details: `Called <strong>swap_chained</strong> on <span title="${C}">CDEXKH...AXIS</span>`,
    amount: "−200.0000000 EURC · +215.4794223 USDC",
  });
  // Received only; and transfers between other accounts aren't the wallet's.
  assert.equal(text(call([t("USDC", "CPOOL", ME, "2.3500000"), t("USDC", "CPOOL", "GOTHER", "9.0000000")]), ME).amount, "+2.3500000 USDC");
  // The same asset out and back in nets: an arbitrage leg, exact to the stroop.
  assert.equal(text(call([t("EURC", ME, "C1", "0.3759191"), t("USDC", ME, "C1", "0.4062285"), t("EURC", "C1", ME, "0.3759191")]), ME).amount, "−0.4062285 USDC");
  assert.equal(text(call([t("XLM", "C1", ME, "0.1000000", null), t("XLM", "C1", ME, "0.2000000", null)]), ME).amount, "+0.3000000 XLM");
  assert.equal(text(call([t("XLM", "C1", ME, "1", null), t("XLM", ME, "C2", "0.0000001", null)]), ME).amount, "+0.9999999 XLM");
  // Two USDCs with different issuers stay apart; a transfer to itself moves nothing.
  assert.equal(text(call([t("USDC", ME, "C1", "5.0000000", "GA"), t("USDC", "C1", ME, "5.0000000", "GB"), t("PYUSD", ME, ME, "1.0000000")]), ME).amount, "−5.0000000 USDC · +5.0000000 USDC");
  // Mints and burns count; amounts it can't read are left out.
  assert.equal(text(call([{ type: "mint", assetCode: "BENJI", to: ME, amount: "3.0000000" }, { type: "burn", assetCode: "X", from: ME, amount: "1e5" }]), ME).amount, "+3.0000000 BENJI");
  assert.equal(text(call([]), ME).amount, "");
  assert.equal(text(call(undefined), ME).amount, "");
  // Escaped: function names and asset codes come from the chain.
  const odd = text(call([t("<b>", "C1", ME, "1.0000000")], { contractFunction: "<img src=x>" }), ME);
  assert.match(odd.details, /Called <strong>&lt;img src=x&gt;<\/strong>/);
  assert.equal(odd.amount, "+1.0000000 &lt;b&gt;");
  // Deployments, uploads, and a call it couldn't read.
  assert.deepEqual(text({ hostFunction: "create", transfers: [] }, ME), { details: "Deployed a contract", amount: "" });
  assert.deepEqual(text({ hostFunction: "upload" }, ME), { details: "Uploaded contract code", amount: "" });
  assert.equal(text(call([], { contractFunction: null }), ME).details, "Contract call");
  assert.equal(text({ type: "invoke_host_function" }, ME).details, "Contract call");
});

test("the rows use it", () => {
  assert.match(html, /\} else if \(tx\.type === "invoke_host_function"\) \{\n\s+\(\{ details, amount \} = contractCallText\(tx, currentData\.address\)\);/);
});
