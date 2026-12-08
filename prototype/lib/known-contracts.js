/**
 * Contracts the Transactions tab can name (lib/describe.js): the protocol,
 * what kind of contract it is, and a display name where there's one.
 *
 * Built from the ids the adapters already hold, so a pool or vault added
 * there is named here too. A contract not listed still gets a sentence, from
 * the function called and what moved.
 */
const BlendAdapter = require("./adapters/blend");
const UpshiftAdapter = require("./adapters/upshift");
const SentoraAdapter = require("./adapters/sentora");
const { AQUARIUS_ROUTER, SOROSWAP_ROUTER } = require("./soroswap-aggregator");

// The KALE farm: plant, work and harvest; harvest mints KALE
// (KALE:GBDVX4VELCDSQ54KQJYTNHXAHFLBCA77ZY2USQBM4CSHTTV7DME7KALE).
const KALE_FARM = "CDL74RF5BLYR2YBLCCI7F5FB6TPSCLKEJUBSD2RSVWZ4YHF3VMFAIGWA";

/** id → { protocol, kind, name } */
const KNOWN = new Map([
  ...BlendAdapter.KNOWN_POOLS.map((p) => [p.contractId, { protocol: "Blend", kind: "blend-pool", name: p.name }]),
  [AQUARIUS_ROUTER, { protocol: "Aquarius", kind: "amm-router", name: null }],
  [SOROSWAP_ROUTER, { protocol: "Soroswap", kind: "amm-router", name: null }],
  ...UpshiftAdapter.KNOWN_VAULTS.map((v) => [v.address, { protocol: "Upshift", kind: "vault", name: v.vault_name }]),
  ...SentoraAdapter.VAULTS.map((v) => [v.vaultContractId, { protocol: "Sentora", kind: "vault", name: v.name }]),
  [KALE_FARM, { protocol: "KALE", kind: "kale-farm", name: null }],
]);

/** The entry for a contract id, or null. */
function knownContract(id) {
  return (id && KNOWN.get(id)) || null;
}

module.exports = { knownContract, KALE_FARM, _all: KNOWN };
