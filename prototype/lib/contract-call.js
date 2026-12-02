/**
 * A contract call's fields for the Transactions tab, from Horizon's
 * invoke_host_function operation: the contract, the function called, and the
 * XLM and classic assets that moved (Horizon's asset_balance_changes).
 *
 * Horizon gives the call's arguments as base64 XDR. For a call, the first is
 * the contract's address and the second the function's name (a Symbol).
 * Transfers of Soroban-only tokens aren't in asset_balance_changes.
 */
const { xdr, scValToNative } = require("@stellar/stellar-sdk");

const HOST_FUNCTIONS = {
  HostFunctionTypeHostFunctionTypeInvokeContract: "invoke",
  HostFunctionTypeHostFunctionTypeCreateContract: "create",
  HostFunctionTypeHostFunctionTypeCreateContractV2: "create",
  HostFunctionTypeHostFunctionTypeUploadContractWasm: "upload",
};

function decode(param) {
  try {
    return scValToNative(xdr.ScVal.fromXDR(param.value, "base64"));
  } catch (_) {
    return null;
  }
}

function contractCall(op) {
  const hostFunction = HOST_FUNCTIONS[op.function] || null;
  let contractId = null;
  let contractFunction = null;
  if (hostFunction === "invoke" && Array.isArray(op.parameters)) {
    const [target, fn] = op.parameters;
    const c = target && target.type === "Address" ? decode(target) : null;
    const f = fn && fn.type === "Sym" ? decode(fn) : null;
    if (typeof c === "string") contractId = c;
    if (typeof f === "string") contractFunction = f;
  }
  const transfers = (Array.isArray(op.asset_balance_changes) ? op.asset_balance_changes : []).map((c) => ({
    type: c.type,
    assetCode: c.asset_type === "native" ? "XLM" : c.asset_code,
    assetIssuer: c.asset_issuer || null,
    from: c.from || null,
    to: c.to || null,
    amount: c.amount,
  }));
  return { hostFunction, contractId, contractFunction, transfers };
}

module.exports = { contractCall };
