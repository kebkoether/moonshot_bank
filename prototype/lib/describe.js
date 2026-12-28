/**
 * One friendly sentence for each operation in a wallet's history, the way a
 * person would say it: "Swapped 200 EURC for 215.48 USDC on Aquarius",
 * "Lent 1,000 USDC on Blend's Fixed pool", "Possible spam: a tiny payment of
 * 0.0000001 XLM from GBXYJ5...5QJC", for the Transactions tab (GET
 * /api/v1/account/:address/history sends it with each record).
 *
 * The words are everyday ones: "wallet", "smart contract", "order",
 * "pending payment"; never Stellar's own (host function, trustline,
 * claimable balance). Contract ids stay out of the sentence: the record has
 * them.
 *
 * describe(op, context) takes a Horizon operation record and returns
 * { text, protocol, rule }:
 * - text: the sentence. Amounts are rounded to read easily (2 decimals from
 *   1 up, 3 significant digits below 1); the exact amounts stay in the
 *   record's other fields.
 * - protocol: "Blend", "Aquarius", … when the contract is one Stellar Scope
 *   knows (lib/known-contracts.js), else null.
 * - rule: which rule wrote it. Those starting "fallback" say only what is
 *   certain (the function called, what moved), not what it was for.
 *
 * Fixed rules only, from what the operation record holds: nothing is looked
 * up. So a claimed balance has no amount (Horizon doesn't put it on the
 * operation), and tokens that exist only as Soroban contracts don't show
 * (Horizon's asset_balance_changes leave them out).
 *
 * context: { address (the wallet), lookalikeOf (from lib/lookalike.js, for
 * this operation), dustBelowXLM (the tab's dust threshold) }.
 */
const { xdr, scValToNative, Asset, Networks } = require("@stellar/stellar-sdk");
const { contractCall } = require("./contract-call");
const { claimWindow } = require("./claim-window");
const { lookupClassic } = require("./token-price-map");
const { SAC_TO_CLASSIC } = require("./sac-mapping");
const { get: getToken } = require("./token-universe");
const { knownContract } = require("./known-contracts");

// ── Words ───────────────────────────────────────────────────────────────────

const STROOPS = 10_000_000n;

/** "123.4500000" → 1234500000n; null when it isn't an amount. */
function toStroops(amount) {
  const m = /^(\d+)(?:\.(\d{1,7}))?$/.exec(String(amount ?? ""));
  return m ? BigInt(m[1]) * STROOPS + BigInt((m[2] || "").padEnd(7, "0")) : null;
}

const commas = (n) => n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** n stroops rounded (half up) to `digits` significant digits, within 7 decimals. */
function roundSignificant(n, digits) {
  const len = String(n).length; // digits of the stroop count
  const drop = len - digits;
  if (drop <= 0) return n;
  const unit = 10n ** BigInt(drop);
  return ((n + unit / 2n) / unit) * unit;
}

/** For reading: 2 decimals from 1 up (trailing zeros dropped), 3 significant digits below 1. */
function fmtStroops(n) {
  if (n < STROOPS) n = roundSignificant(n, 3);
  if (n >= STROOPS) {
    const cents = (n + 50_000n) / 100_000n;
    const frac = String(cents % 100n).padStart(2, "0").replace(/0+$/, "");
    return commas(cents / 100n) + (frac ? `.${frac}` : "");
  }
  const frac = String(n).padStart(7, "0").replace(/0+$/, "");
  return frac ? `0.${frac}` : "0";
}

const fmtAmount = (amount) => {
  const n = toStroops(amount);
  return n == null ? String(amount) : fmtStroops(n);
};

/** A price: 4 significant digits (every whole digit from 1,000 up). */
function fmtPrice(price) {
  const n = toStroops(price);
  if (n == null) return String(price);
  const r = n >= 1000n * STROOPS ? ((n + STROOPS / 2n) / STROOPS) * STROOPS : roundSignificant(n, 4);
  const whole = r / STROOPS;
  const frac = String(r % STROOPS).padStart(7, "0").replace(/0+$/, "");
  return commas(whole) + (frac ? `.${frac}` : "");
}

/** "2031-11-30T00:00:00Z" → "Nov 30, 2031" */
const fmtDate = (iso) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

/** The page's short form of an address: GABCDE...WXYZ. */
const short = (a) => (a && a.length > 12 ? `${a.slice(0, 6)}...${a.slice(-4)}` : String(a || ""));

// Well-known classic assets with their real issuers (lib/sac-mapping.js);
// the price map knows more (lib/token-price-map.js).
const KNOWN_ISSUERS = new Map();
for (const { code, issuer } of Object.values(SAC_TO_CLASSIC)) {
  if (code && issuer) KNOWN_ISSUERS.set(code, [...(KNOWN_ISSUERS.get(code) || []), issuer]);
}

/**
 * An asset's name: its code, with the issuer when the code belongs to a
 * better-known asset from another issuer (anyone can issue a "USDC").
 */
function assetLabel(code, issuer) {
  if (!code || code === "native") return "XLM";
  if (!issuer) return code;
  if ((KNOWN_ISSUERS.get(code) || []).includes(issuer) || lookupClassic(code, issuer, { strict: true })) return code;
  if (code === "XLM" || KNOWN_ISSUERS.has(code) || lookupClassic(code, null)) return `${code} (issuer ${short(issuer)})`;
  return code;
}

/** "native" or "CODE:ISSUER" → its name. */
function canonicalLabel(s) {
  if (!s || s === "native") return "XLM";
  const [code, issuer] = String(s).split(":");
  return assetLabel(code, issuer);
}

/** "A", "A and B", "A, B and C" */
function list(items) {
  if (items.length <= 1) return items[0] || "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

const result = (text, rule, protocol = null) => ({ text, protocol, rule });

// ── What moved in a contract call ───────────────────────────────────────────

/**
 * The wallet's net change per asset in a contract call's transfers:
 * { outs: ["100 USDC"], ins: ["98.5 XLM"], legs }.
 */
function netsOf(transfers, address) {
  const net = new Map(); // key → { label, n, code, issuer }
  const legs = [];
  for (const t of transfers) {
    const n = toStroops(t.amount);
    if (n == null) continue;
    const sign = t.to === address ? 1n : t.from === address ? -1n : 0n;
    if (t.to === address && t.from === address) continue;
    if (!sign) continue;
    legs.push(t);
    const key = `${t.assetCode}:${t.assetIssuer || ""}`;
    const e = net.get(key) || { label: assetLabel(t.assetCode, t.assetIssuer), n: 0n, code: t.assetCode, issuer: t.assetIssuer };
    e.n += sign * n;
    net.set(key, e);
  }
  const outs = [], ins = [];
  for (const e of net.values()) {
    if (e.n < 0n) outs.push({ ...e, n: -e.n });
    else if (e.n > 0n) ins.push(e);
  }
  const words = (xs) => xs.map((e) => `${fmtStroops(e.n)} ${e.label}`);
  return { outs: words(outs), ins: words(ins), outEntries: outs, inEntries: ins, legs };
}

/** ["sent 100 USDC", "received 98 XLM"] */
const movedWords = ({ outs, ins }) => [outs.length ? `sent ${list(outs)}` : "", ins.length ? `received ${list(ins)}` : ""].filter(Boolean);

/** " and sent 100 USDC and received 98 XLM" (or ""). */
const movedClause = (nets) => movedWords(nets).map((w) => ` and ${w}`).join("");

/** "Blend's Fixed pool" (from "Fixed Pool V2"), "Aquarius". */
function named(k) {
  if (!k.name) return k.protocol;
  const m = /^(.+?) Pool V\d+$/.exec(k.name);
  return m ? `${k.protocol}'s ${m[1]} pool` : `${k.protocol} (${k.name})`;
}

/** "the Sentora USDC vault on Upshift", "the Sentora XLM Vault". */
function vaultPhrase(k) {
  const name = k.name || k.protocol;
  const v = /vault$/i.test(name) ? `the ${name}` : `the ${name} vault`;
  return name.includes(k.protocol) ? v : `${v} on ${k.protocol}`;
}

// ── Blend ───────────────────────────────────────────────────────────────────

// Blend v2's request types (pool/src/pool/actions.rs, RequestType).
const BLEND_REQUESTS = {
  0: { verb: "lent", dir: "out" },
  1: { verb: "withdrew", dir: "in" },
  2: { verb: "added", dir: "out", tail: " as collateral" },
  3: { verb: "withdrew", dir: "in", tail: " of collateral" },
  4: { verb: "borrowed", dir: "in" },
  5: { verb: "repaid", dir: "out" },
  6: { auction: "filled a liquidation auction" },
  7: { auction: "filled a bad-debt auction" },
  8: { auction: "filled an interest auction" },
  9: { auction: "cancelled a liquidation auction" },
};

function decodeParam(p) {
  try {
    return scValToNative(xdr.ScVal.fromXDR(p.value, "base64"));
  } catch (_) {
    return null;
  }
}

/** submit's requests ([{ request_type, address, amount }]), or null when they aren't Blend's shape. */
function blendRequests(op) {
  const params = Array.isArray(op.parameters) ? op.parameters : [];
  const last = params.length >= 3 ? decodeParam(params[params.length - 1]) : null;
  if (!Array.isArray(last) || !last.length) return null;
  const ok = last.every((r) => r && typeof r === "object" && Number.isInteger(r.request_type)
    && r.request_type in BLEND_REQUESTS && typeof r.address === "string" && typeof r.amount === "bigint");
  return ok ? last : null;
}

const sacIdCache = new Map();
/** The Stellar Asset Contract id of a classic asset (mainnet). */
function sacId(code, issuer, passphrase) {
  const key = `${code}:${issuer || ""}:${passphrase}`;
  if (!sacIdCache.has(key)) {
    let id = null;
    try {
      id = (code === "XLM" && !issuer ? Asset.native() : new Asset(code, issuer)).contractId(passphrase);
    } catch (_) { /* not a classic asset */ }
    sacIdCache.set(key, id);
  }
  return sacIdCache.get(key);
}

/** A request amount in the token's units, as 7-decimal stroops (null when it isn't a real amount). */
function requestStroops(amount, decimals) {
  // "Withdraw everything" is often asked as a huge number; that's no amount.
  if (amount <= 0n || amount >= 10n ** 18n) return null;
  return decimals >= 7 ? amount / 10n ** BigInt(decimals - 7) : amount * 10n ** BigInt(7 - decimals);
}

/**
 * Each request's clause ("lent 1,000 USDC"), with its request and how many
 * requests in the call use its asset: [{ r, text, uses }].
 */
function blendClauses(requests, nets, passphrase) {
  // The assets the wallet moved, by contract id: their names, and the amount in each direction.
  const names = new Map();
  const moved = new Map();
  for (const [entries, dir] of [[nets.outEntries, "out"], [nets.inEntries, "in"]]) {
    for (const e of entries) {
      const id = sacId(e.code, e.issuer, passphrase);
      if (!id) continue;
      names.set(id, { label: e.label, decimals: 7 });
      moved.set(`${id}:${dir}`, e.n);
    }
  }
  const nameOf = (id) => names.get(id) || (() => {
    const t = getToken(id);
    return t && t.symbol ? { label: t.symbol, decimals: Number.isInteger(t.decimals) ? t.decimals : 7 } : null;
  })();
  const uses = new Map(); // asset → how many requests use it
  for (const r of requests) if (BLEND_REQUESTS[r.request_type].dir) uses.set(r.address, (uses.get(r.address) || 0) + 1);
  return requests.map((r) => {
    const t = BLEND_REQUESTS[r.request_type];
    if (t.auction) return { r, text: t.auction, uses: 0 };
    const info = nameOf(r.address);
    // What moved, when this is the only request for the asset; otherwise
    // (repay and withdraw in one call, say) the pool nets them, so the
    // request's own amount.
    const n = uses.get(r.address) === 1 && moved.has(`${r.address}:${t.dir}`)
      ? moved.get(`${r.address}:${t.dir}`)
      : info ? requestStroops(r.amount, info.decimals) : null;
    const what = info ? `${n != null ? `${fmtStroops(n)} ` : ""}${info.label}` : "a token";
    return { r, text: `${t.verb} ${what}${t.tail || ""}`, uses: uses.get(r.address) };
  });
}

/** "Lent 1,000 USDC and borrowed 500 XLM on Blend (Fixed Pool V2)" */
function blendSentence(op, call, nets, requests, where, passphrase) {
  const clauses = blendClauses(requests, nets, passphrase);
  // An auction's own sentence says nothing of what moved: add it, unless
  // other requests in the call already say it.
  const auctions = requests.some((r) => BLEND_REQUESTS[r.request_type].auction);
  const onlyAuctions = requests.every((r) => BLEND_REQUESTS[r.request_type].auction);
  const extra = auctions && onlyAuctions && (nets.outs.length || nets.ins.length)
    ? ` (${[nets.ins.length ? `received ${list(nets.ins)}` : "", nets.outs.length ? `paid ${list(nets.outs)}` : ""].filter(Boolean).join(", ")})`
    : "";
  return `${cap(list(clauses.map((c) => c.text)))} on ${where}${extra}`;
}

/**
 * The wallet's own Blend call, for one asset it moved: the sentence of the
 * one request that uses that asset ("Repaid 80.72 EURC on Blend's Fixed
 * pool"), for the history file's row of that asset. null when the call has
 * a single request (its sentence already is that request's), when no
 * request or more than one uses the asset (the pool nets them), or when it
 * isn't a Blend submit.
 */
function blendLeg(op, asset, ctx) {
  if (op.type !== "invoke_host_function") return null;
  if (op.source_account && op.source_account !== ctx.address) return null;
  const call = contractCall(op);
  if (!/^submit/.test(call.contractFunction || "")) return null;
  const k = knownContract(call.contractId);
  if (k && k.kind !== "blend-pool") return null;
  const requests = blendRequests(op);
  if (!requests || requests.length < 2) return null;
  const passphrase = ctx.networkPassphrase || Networks.PUBLIC;
  const id = asset.asset_id === "native" ? sacId("XLM", null, passphrase) : sacId(asset.asset, asset.asset_id, passphrase);
  const mine = blendClauses(requests, netsOf(call.transfers, ctx.address), passphrase).filter((c) => c.r.address === id && c.uses);
  if (mine.length !== 1 || mine[0].uses !== 1) return null;
  return result(`${cap(mine[0].text)} on ${k ? named(k) : "a lending pool"}`, "blend-leg", k ? k.protocol : null);
}

// ── Contract calls ──────────────────────────────────────────────────────────

function describeCall(op, ctx) {
  const { address } = ctx;
  const call = contractCall(op);
  if (call.hostFunction === "create") return result("Created a new smart contract", "deploy");
  if (call.hostFunction === "upload") return result("Uploaded smart contract code", "deploy");
  const fn = call.contractFunction || "";
  const nets = netsOf(call.transfers, address);
  const k = knownContract(call.contractId);
  const byOther = op.source_account && op.source_account !== address;
  const contract = "a smart contract";

  if (k && !byOther) {
    const where = named(k);
    if (k.kind === "blend-pool") {
      const requests = /^submit/.test(fn) ? blendRequests(op) : null;
      if (requests) return result(blendSentence(op, call, nets, requests, where, ctx.networkPassphrase), "blend", k.protocol);
      if (fn === "claim") {
        return result(nets.ins.length ? `Claimed ${list(nets.ins)} in rewards on ${where}` : `Claimed rewards on ${where}`, "blend-claim", k.protocol);
      }
    }
    if (k.kind === "amm-router") {
      if (/^swap/.test(fn)) {
        const text = nets.outs.length && nets.ins.length ? `Swapped ${list(nets.outs)} for ${list(nets.ins)}`
          : nets.outs.length ? `Swapped ${list(nets.outs)}` : nets.ins.length ? `Swapped for ${list(nets.ins)}` : "Swapped tokens";
        return result(`${text} on ${where}`, "amm-swap", k.protocol);
      }
      if (/^(deposit|add_liquidity)/.test(fn)) {
        return result(`Added ${nets.outs.length ? list(nets.outs) : "tokens"} to a pool on ${where}`, "amm-deposit", k.protocol);
      }
      if (/^(withdraw|remove_liquidity)/.test(fn)) {
        return result(`Withdrew ${nets.ins.length ? list(nets.ins) : "tokens"} from a pool on ${where}`, "amm-withdraw", k.protocol);
      }
      if (/^claim/.test(fn)) {
        return result(nets.ins.length ? `Claimed ${list(nets.ins)} in rewards on ${where}` : `Claimed rewards on ${where}`, "amm-claim", k.protocol);
      }
    }
    if (k.kind === "vault") {
      if (nets.outs.length && !nets.ins.length) return result(`Deposited ${list(nets.outs)} into ${vaultPhrase(k)}`, "vault-deposit", k.protocol);
      if (nets.ins.length && !nets.outs.length) return result(`Withdrew ${list(nets.ins)} from ${vaultPhrase(k)}`, "vault-withdraw", k.protocol);
    }
    if (k.kind === "kale-farm") {
      if (fn === "plant") return result(nets.outs.length ? `Planted ${list(nets.outs)} on the KALE farm` : "Planted on the KALE farm", "kale-plant", k.protocol);
      if (fn === "work") return result("Worked on the KALE farm", "kale-work", k.protocol);
      if (fn === "harvest") return result(nets.ins.length ? `Harvested ${list(nets.ins)} on the KALE farm` : "Harvested on the KALE farm", "kale-harvest", k.protocol);
    }
    return result(`Used ${k.kind === "vault" ? vaultPhrase(k) : where}${movedClause(nets)}`, "fallback-known", k.protocol);
  }

  // A token's own transfer: the wallet sent or received it.
  if (/^transfer(_from)?$/.test(fn) && nets.legs.length === 1) {
    const t = nets.legs[0];
    const amount = `${fmtAmount(t.amount)} ${assetLabel(t.assetCode, t.assetIssuer)}`;
    return t.from === address
      ? result(`Sent ${amount} to ${short(t.to)}`, "token-transfer")
      : result(`Received ${amount} from ${short(t.from)}`, "token-transfer");
  }

  if (byOther) {
    if (nets.ins.length && !nets.outs.length) {
      return result(`Received ${list(nets.ins)} from ${contract}`, "contract-received");
    }
    // Another account's call that names this one but moves none of its money.
    if (!nets.legs.length) {
      return result("Included in another wallet's smart contract call, with nothing moving in or out", "other-call");
    }
    const moved = movedWords(nets);
    return result(`In another wallet's smart contract call, this wallet ${moved.length ? list(moved) : "sent tokens and got the same back"}`, "fallback-other");
  }

  // Blend's request shape on a pool Stellar Scope doesn't list.
  if (/^submit/.test(fn)) {
    const requests = blendRequests(op);
    if (requests) return result(blendSentence(op, call, nets, requests, "a lending pool", ctx.networkPassphrase), "blend-shape");
  }
  // A contract Stellar Scope doesn't know: the function's name and the
  // direction of what moved, when both say the same thing.
  if (/swap|^strict_(send|receive)$/i.test(fn) && nets.outs.length && nets.ins.length) {
    return result(`Swapped ${list(nets.outs)} for ${list(nets.ins)}`, "swap-by-name");
  }
  if (/^(claim|harvest)/i.test(fn) && nets.ins.length && !nets.outs.length) {
    const verb = /^harvest/i.test(fn) ? "Harvested" : "Claimed";
    return result(`${verb} ${list(nets.ins)} from ${contract}`, "claim-by-name");
  }
  if (/^deposit/i.test(fn) && !/burn/i.test(fn) && nets.outs.length && !nets.ins.length) {
    return result(`Deposited ${list(nets.outs)} into ${contract}`, "deposit-by-name");
  }
  if (/^(withdraw|redeem)/i.test(fn) && nets.ins.length && !nets.outs.length) {
    return result(`Withdrew ${list(nets.ins)} from ${contract}`, "withdraw-by-name");
  }
  return result(`Used ${contract}${movedClause(nets)}`, "fallback-contract");
}

// ── Offers ──────────────────────────────────────────────────────────────────

function describeOffer(op) {
  const selling = op.selling_asset_type === "native" ? "XLM" : assetLabel(op.selling_asset_code, op.selling_asset_issuer);
  const buying = op.buying_asset_type === "native" ? "XLM" : assetLabel(op.buying_asset_code, op.buying_asset_issuer);
  const isNew = op.offer_id == null || String(op.offer_id) === "0";
  const zero = toStroops(op.amount) === 0n;
  const buy = op.type === "manage_buy_offer";
  if (zero) {
    return result(buy ? `Cancelled an order to buy ${buying} with ${selling}` : `Cancelled an order to sell ${selling} for ${buying}`, "offer-cancel");
  }
  // A sell offer's price is in what it buys per unit sold; a buy offer's in
  // what it sells per unit bought (Horizon's fields).
  const terms = buy
    ? `buy ${fmtAmount(op.amount)} ${buying} with ${selling} at ${fmtPrice(op.price)} ${selling} each`
    : `sell ${fmtAmount(op.amount)} ${selling} for ${buying} at ${fmtPrice(op.price)} ${buying} each`;
  return isNew
    ? result(`Placed an order to ${terms}`, "offer-new")
    : result(`Updated an order to ${terms}`, "offer-change");
}

// ── Claimable balances ──────────────────────────────────────────────────────

function describeCreateClaimable(op, address) {
  const [code, issuer] = op.asset === "native" ? ["XLM", null] : String(op.asset || "").split(":");
  const amount = `${fmtAmount(op.amount)} ${assetLabel(code, issuer)}`;
  const claimants = Array.isArray(op.claimants) ? op.claimants : [];
  if (op.source_account !== address) {
    return result(`${short(op.source_account)} sent ${amount} for this wallet to claim`, "set-aside-for-you");
  }
  const others = claimants.filter((c) => c.destination !== address);
  if (!others.length) {
    // To itself: a lock (AQUA for ICE) when it can be claimed only later.
    const self = claimants.find((c) => c.destination === address);
    const at = Date.parse(op.created_at) / 1000;
    const w = self && Number.isFinite(at) ? claimWindow(self.predicate, at) : null;
    if (w && w.status === "later" && w.from) return result(`Locked ${amount} until ${fmtDate(w.from)}`, "lock");
    return result(`Set aside ${amount} for this wallet to claim later`, "set-aside");
  }
  const who = others.length === 1 ? short(others[0].destination) : `${others.length} wallets`;
  return result(`Sent ${amount} for ${who} to claim`, "set-aside");
}

// ── Everything else ─────────────────────────────────────────────────────────

const pathAmount = (op, prefix) => {
  const code = op[`${prefix}asset_type`] === "native" ? "XLM" : op[`${prefix}asset_code`];
  return assetLabel(code, op[`${prefix}asset_type`] === "native" ? null : op[`${prefix}asset_issuer`]);
};

function describe(op, ctx) {
  const { address } = ctx;
  const dust = ctx.dustBelowXLM ?? 0.01;
  const context = { networkPassphrase: Networks.PUBLIC, ...ctx };
  // A look-alike of an address the wallet paid (address poisoning).
  const lookIn = ctx.lookalikeOf ? `, a look-alike of ${short(ctx.lookalikeOf)}, an address you've paid` : "";
  const lookOut = ctx.lookalikeOf ? `. Check this address: it looks like ${short(ctx.lookalikeOf)}, which you've also paid` : "";

  switch (op.type) {
    case "payment": {
      const amount = `${fmtAmount(op.amount)} ${op.asset_type === "native" ? "XLM" : assetLabel(op.asset_code, op.asset_issuer)}`;
      if (op.to === address && op.from !== address) {
        if (op.asset_type === "native" && parseFloat(op.amount) < dust) {
          // From a look-alike of an address the wallet paid, a tiny payment is
          // address poisoning: it's there to be copied by mistake next time.
          if (lookIn) return result(`Possible scam: a tiny payment of ${amount} from ${short(op.from)}${lookIn}`, "lookalike-in");
          return result(`Possible spam: a tiny payment of ${amount} from ${short(op.from)}`, "spam-dust");
        }
        if (lookIn) return result(`Possible scam: ${amount} from ${short(op.from)}${lookIn}`, "lookalike-in");
        return result(`Received ${amount} from ${short(op.from)}`, "receive");
      }
      if (op.from === address && op.to !== address) {
        if (lookOut) return result(`Sent ${amount} to ${short(op.to)}${lookOut}`, "lookalike-out");
        return result(`Sent ${amount} to ${short(op.to)}`, "send");
      }
      if (op.from === address && op.to === address) return result(`Sent ${amount} to itself`, "send-self");
      break;
    }
    case "path_payment_strict_send":
    case "path_payment_strict_receive": {
      const got = `${fmtAmount(op.amount)} ${pathAmount(op, "")}`;
      const paid = `${fmtAmount(op.source_amount)} ${pathAmount(op, "source_")}`;
      const sameAsset = pathAmount(op, "") === pathAmount(op, "source_");
      if (op.from === address && op.to === address) return result(`Swapped ${paid} for ${got}`, "swap-path");
      if (op.from === address) {
        if (lookOut) return result(`Sent ${got} to ${short(op.to)}${lookOut}`, "lookalike-out");
        return result(`Sent ${got} to ${short(op.to)}${sameAsset ? "" : `, paying with ${paid}`}`, "send-path");
      }
      if (op.to === address) {
        if (lookIn) return result(`Possible scam: ${got} from ${short(op.from)}${lookIn}`, "lookalike-in");
        return result(`Received ${got} from ${short(op.from)}`, "receive-path");
      }
      break;
    }
    case "manage_sell_offer":
    case "manage_buy_offer":
    case "create_passive_sell_offer":
      if (op.source_account === address) return describeOffer(op);
      break;
    case "liquidity_pool_deposit": {
      if (op.source_account !== address) break;
      const reserves = op.reserves_deposited || [];
      const pool = (reserves.length ? reserves : op.reserves_max || []).map((r) => canonicalLabel(r.asset)).join("/");
      const what = reserves.map((r) => `${fmtAmount(r.amount)} ${canonicalLabel(r.asset)}`);
      return result(`Added ${what.length ? list(what) : "tokens"} to the ${pool} pool`, "pool-deposit", "Stellar AMM");
    }
    case "liquidity_pool_withdraw": {
      if (op.source_account !== address) break;
      const reserves = op.reserves_received || [];
      const pool = (reserves.length ? reserves : op.reserves_min || []).map((r) => canonicalLabel(r.asset)).join("/");
      const what = reserves.map((r) => `${fmtAmount(r.amount)} ${canonicalLabel(r.asset)}`);
      return result(`Withdrew ${what.length ? list(what) : "tokens"} from the ${pool} pool`, "pool-withdraw", "Stellar AMM");
    }
    case "create_claimable_balance":
      return describeCreateClaimable(op, address);
    case "claim_claimable_balance":
      if (op.claimant === address || op.source_account === address) return result("Claimed a pending payment", "claim");
      break;
    case "invoke_host_function":
      return describeCall(op, context);
    case "create_account": {
      const amount = `${fmtAmount(op.starting_balance)} XLM`;
      if (op.account === address) {
        if (lookIn) return result(`Possible scam: this wallet was created with ${amount} by ${short(op.funder)}${lookIn}`, "lookalike-in");
        return result(`This wallet was created by ${short(op.funder)} with ${amount}`, "opened");
      }
      if (op.funder === address) {
        if (lookOut) return result(`Created a new wallet ${short(op.account)} with ${amount}${lookOut}`, "lookalike-out");
        return result(`Created a new wallet ${short(op.account)} with ${amount}`, "fund");
      }
      break;
    }
    case "account_merge":
      if (op.account === address) return result(`Closed this wallet and moved its XLM to ${short(op.into)}`, "merge-out");
      if (op.into === address) return result(`${short(op.account)} closed its wallet and moved its XLM here`, "merge-in");
      break;
    case "change_trust": {
      if (op.source_account !== address) break;
      const what = op.asset_type === "liquidity_pool_shares" ? "a pool's shares" : assetLabel(op.asset_code, op.asset_issuer);
      return toStroops(op.limit) === 0n
        ? result(`Removed ${what} from this wallet's assets`, "trust-remove")
        : result(`Added ${what} to this wallet's assets`, "trust-add");
    }
    case "allow_trust":
    case "set_trust_line_flags": {
      const code = op.asset_code;
      if (op.trustor === address) return result(`The ${code} issuer changed this wallet's access to ${code}`, "permission");
      if (op.source_account === address) return result(`Changed ${short(op.trustor)}'s access to ${code}`, "permission");
      break;
    }
    case "clawback": {
      const amount = `${fmtAmount(op.amount)} ${op.asset_code}`;
      if (op.from === address) return result(`The ${op.asset_code} issuer took back ${amount} from this wallet`, "clawback");
      if (op.source_account === address) return result(`Took back ${amount} from ${short(op.from)}`, "clawback");
      break;
    }
    case "clawback_claimable_balance":
      if (op.source_account === address) return result("Took back a pending payment it had issued", "clawback");
      break;
    case "set_options":
      if (op.source_account === address) return result("Changed this wallet's settings", "settings");
      break;
    case "manage_data":
      if (op.source_account === address) {
        return op.value == null || op.value === ""
          ? result(`Removed "${op.name}" from this wallet's data`, "data")
          : result(`Saved "${op.name}" in this wallet's data`, "data");
      }
      break;
    case "bump_sequence":
      if (op.source_account === address) return result("Updated this wallet's sequence number", "settings");
      break;
    case "begin_sponsoring_future_reserves":
      if (op.source_account === address) return result(`Started covering the minimum balance of ${short(op.sponsored_id)}`, "sponsor");
      if (op.sponsored_id === address) return result(`${short(op.source_account)} started covering this wallet's minimum balance`, "sponsor");
      break;
    case "end_sponsoring_future_reserves":
    case "revoke_sponsorship":
      return result("Stopped covering a minimum balance", "sponsor");
    case "inflation":
      return result("Ran the network's inflation payout", "settings");
    case "extend_footprint_ttl":
      return result("Paid to keep smart contract data stored longer", "settings");
    case "restore_footprint":
      return result("Restored expired smart contract data", "settings");
    default:
      break;
  }
  const by = op.source_account && op.source_account !== address ? ` by ${short(op.source_account)}` : "";
  return result(`Took part in a transaction${by}`, "fallback-op");
}

module.exports = {
  describe, blendLeg, fmtAmount, fmtPrice, fmtDate, assetLabel, canonicalLabel, short, cap, list,
  _blendRequests: blendRequests,
};
