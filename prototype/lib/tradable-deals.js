// Tradable's private credit direct deals on Stellar, for the RWA tab's one
// combined row (PCDEALS).
//
// Tradable (tradable.xyz) puts each private credit deal on Stellar as its own
// token contract, named "Private Credit Direct Deal<number>" (most with the
// symbol PC000). Its deal registry lists every one: list() returns the token
// contracts. Each token keeps, in its instance storage:
//   Config       { token_name, token_symbol, decimals, metadata_uri, ... }
//   Nav          { value, decimals, timestamp }: Tradable's NAV per token
//   TotalSupply  the tokens outstanding
// so one getLedgerEntries request reads them all. The deals are in US
// dollars: investors pay in USDC.
//
// Each Config's metadata_uri is a JSON file on Tradable's IPFS gateway with
// the deal's anonymized title and its minimum target IRR. An IPFS file never
// changes, so each is fetched once and kept. A deal whose file can't be read
// still counts; the page shows it by number.

const { xdr, Address, scValToNative } = require("@stellar/stellar-sdk");
const rpcLib = require("./soroban-rpc");
const safeFetch = require("./safe-fetch");

const REGISTRY = "CC7CVKHDNLYOFWFKDELW5CURYVM5TB2AF4LUVZHJMOMHEPWKGFGBMWYW";
// The registry also lists VALTS (AltsABF Tokenized Feeder Fund), a fund
// with a row of its own.
const DIRECT_DEAL = /^Private Credit Direct Deal\s*/;
const CONTRACT = /^C[A-Z2-7]{55}$/;
const METADATA_URI = /^https:\/\/ipfs\.tradable\.xyz\/ipfs\/[A-Za-z0-9]+$/;
// Deals are issued at 1.00 a token. A NAV outside 0.01 to 10 is a misread
// scale (wrong decimals: 18 for 7 gives 1e-11), not a price, so the total
// isn't given. A written-down loan stays inside it.
const MIN_NAV = 0.01;
const MAX_NAV = 10;

const _metadata = new Map(); // metadata_uri -> { title, targetIrr }

function instanceKey(contractId) {
  return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: new Address(contractId).toScAddress(),
    key: xdr.ScVal.scvLedgerKeyContractInstance(),
    durability: xdr.ContractDataDurability.persistent,
  }));
}

// A contract's instance storage as { Config, Nav, TotalSupply, ... }: the
// keys that are a one-symbol vec. (Role keys carry more and are skipped.)
function storageOf(entry) {
  const instance = rpcLib.contractDataScVal(entry)?.instance;
  if (!instance) throw new Error("not a contract instance");
  const out = {};
  for (const e of instance.storage || []) {
    const k = scValToNative(e.key);
    if (Array.isArray(k) && k.length === 1 && typeof k[0] === "string") out[k[0]] = scValToNative(e.val);
  }
  return out;
}

// One deal from its storage, or null when it isn't a direct deal.
function dealFrom(contractId, store) {
  const cfg = store.Config;
  if (!cfg || typeof cfg !== "object") throw new Error(`Tradable ${contractId}: no Config`);
  const name = typeof cfg.token_name === "string" ? cfg.token_name : "";
  if (!DIRECT_DEAL.test(name)) return null;
  const decimals = Number(cfg.decimals);
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) throw new Error(`Tradable ${contractId}: decimals ${cfg.decimals}`);
  const supply = store.TotalSupply === undefined ? 0n : store.TotalSupply; // none minted yet
  if (typeof supply !== "bigint" || supply < 0n) throw new Error(`Tradable ${contractId}: supply ${supply}`);
  const units = Number(supply) / 10 ** decimals;
  const deal = {
    contractId,
    deal: name.replace(DIRECT_DEAL, "").trim(),
    symbol: typeof cfg.token_symbol === "string" ? cfg.token_symbol : "",
    units,
    metadataUri: typeof cfg.metadata_uri === "string" ? cfg.metadata_uri : null,
  };
  if (units === 0) return deal; // nothing to value
  const nav = store.Nav;
  const navDecimals = Number(nav?.decimals);
  const price = typeof nav?.value === "bigint" ? Number(nav.value) / 10 ** navDecimals : NaN;
  if (!Number.isInteger(navDecimals) || navDecimals < 0 || navDecimals > 18 || !(price >= MIN_NAV && price <= MAX_NAV)) {
    throw new Error(`Tradable ${contractId}: NAV ${nav?.value} at ${nav?.decimals} decimals isn't believable`);
  }
  deal.nav = price;
  deal.usd = units * price;
  deal.navDate = new Date(Number(nav.timestamp) * 1000).toISOString().slice(0, 10); // seconds
  return deal;
}

async function metadataFor(uri) {
  if (!uri || !METADATA_URI.test(uri)) return null; // two deals point at a placeholder
  if (_metadata.has(uri)) return _metadata.get(uri);
  try {
    const res = await safeFetch.publicFetch(uri, { timeoutMs: 5000, maxBytes: 64 * 1024 });
    if (!res.ok) return null;
    const j = await res.json();
    const title = typeof j?.anonymized_title === "string" ? j.anonymized_title.replace(/\s+/g, " ").trim().slice(0, 120) : "";
    const irr = parseFloat(j?.min_target_irr);
    const m = { title: title || null, targetIrr: Number.isFinite(irr) && irr > 0 && irr < 100 ? irr : null };
    _metadata.set(uri, m);
    return m;
  } catch (e) {
    console.warn(`[tradable-deals] metadata ${uri}: ${e.message}`);
    return null; // tried again next time
  }
}

/**
 * Every funded direct deal in Tradable's registry, biggest first, and their
 * total in USD. Throws when the registry or any deal can't be read, or a NAV
 * isn't believable: no total rather than a short one.
 */
async function readDirectDeals() {
  const list = scValToNative(await rpcLib.simulateContractCall(REGISTRY, "list"));
  if (!Array.isArray(list) || !list.every((c) => typeof c === "string" && CONTRACT.test(c))) {
    throw new Error("Tradable registry: list() isn't a list of contracts");
  }
  const keys = list.map(instanceKey);
  const entries = await rpcLib.getLedgerEntries(keys);
  const deals = [];
  list.forEach((contractId, i) => {
    const entry = entries.get(keys[i].toXDR("base64"));
    if (!entry) throw new Error(`Tradable ${contractId}: no contract instance`);
    const deal = dealFrom(contractId, storageOf(entry));
    if (deal && deal.units > 0) deals.push(deal);
  });
  await Promise.all(deals.map(async (d) => {
    const m = await metadataFor(d.metadataUri);
    d.title = m?.title ?? null;
    d.targetIrr = m?.targetIrr ?? null;
    delete d.metadataUri;
  }));
  deals.sort((a, b) => b.usd - a.usd);
  return { deals, totalUsd: deals.reduce((sum, d) => sum + d.usd, 0) };
}

function _resetForTests() {
  _metadata.clear();
}

module.exports = { REGISTRY, readDirectDeals, dealFrom, instanceKey, _resetForTests };
