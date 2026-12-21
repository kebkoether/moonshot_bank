/**
 * Stellar's terms in everyday words, and a short explanation for the few
 * that have to stay.
 *
 * Horizon names operations like code: "path_payment_strict_send",
 * "invoke_host_function", "change_trust". The wallet page showed those
 * names with the underscores swapped for spaces. Here each one gets a name
 * a person would use ("Converted payment", "Smart contract", "Added token")
 * and a sentence on what it does. The code name stays in the tooltip, for
 * anyone who knows it.
 *
 * Some words can't be swapped out (memo, fee, the XLM a wallet has to
 * keep). Those get a small (?) next to them: tipHtml(term) is a button
 * that shows the explanation on hover, tap or keyboard focus (the page's
 * data-defi-tip cards), and screen readers read it from its label.
 *
 * Plain script, no dependencies: the page loads it with <script src>, and the
 * tests require() it.
 */
(function (root) {
  // Every operation type Horizon has: [name, what it does].
  const OPS = {
    payment: ["Payment", "Sent a token from one wallet to another."],
    path_payment_strict_send: ["Converted payment", "Sent one token and delivered another, converted on Stellar's exchange on the way. A wallet that pays itself this way is swapping."],
    path_payment_strict_receive: ["Converted payment", "Sent one token and delivered another, converted on Stellar's exchange on the way. A wallet that pays itself this way is swapping."],
    create_account: ["New wallet", "Created a wallet by sending it its first XLM. A Stellar wallet exists only once it has some."],
    account_merge: ["Wallet closed", "Closed a wallet and sent all its XLM to another one."],
    change_trust: ["Token setting", "Added a token the wallet can hold, or removed one. Stellar calls this a trustline."],
    manage_sell_offer: ["Sell order", "Placed, changed or cancelled an order to sell a token on Stellar's built-in exchange."],
    manage_buy_offer: ["Buy order", "Placed, changed or cancelled an order to buy a token on Stellar's built-in exchange."],
    create_passive_sell_offer: ["Sell order", "Placed an order to sell a token on Stellar's built-in exchange, one that waits for others to take it."],
    invoke_host_function: ["Smart contract", "Used a smart contract: an app on Stellar, such as a swap, a loan or a deposit."],
    set_options: ["Wallet settings", "Changed the wallet's settings, such as who can sign for it or its home domain."],
    allow_trust: ["Token permission", "A token's issuer let a wallet hold its token, or stopped it."],
    set_trust_line_flags: ["Token permission", "A token's issuer let a wallet hold its token, or stopped it."],
    manage_data: ["Saved data", "Saved, changed or removed a small piece of data on the wallet."],
    bump_sequence: ["Counter update", "Moved the wallet's transaction counter forward, so transactions it signed earlier can't be used any more."],
    create_claimable_balance: ["Pending payment", "Set tokens aside for a wallet to claim later. Airdrops often come this way."],
    claim_claimable_balance: ["Claimed payment", "Accepted tokens that had been set aside for the wallet."],
    clawback: ["Taken back", "A token's issuer took some of its token back from a wallet."],
    clawback_claimable_balance: ["Taken back", "A token's issuer took back a pending payment of its token."],
    begin_sponsoring_future_reserves: ["Sponsorship", "Started paying the XLM another wallet has to keep (its reserve)."],
    end_sponsoring_future_reserves: ["Sponsorship", "Accepted another wallet paying the XLM this one has to keep."],
    revoke_sponsorship: ["Sponsorship ended", "Stopped paying the XLM another wallet has to keep, or handed it over."],
    liquidity_pool_deposit: ["Pool deposit", "Added two tokens to one of Stellar's liquidity pools, to earn a share of its trading fees."],
    liquidity_pool_withdraw: ["Pool withdrawal", "Took tokens back out of one of Stellar's liquidity pools."],
    inflation: ["Inflation", "An old operation that paid out new XLM. Stellar no longer runs it."],
    extend_footprint_ttl: ["Contract upkeep", "Paid to keep a smart contract's data stored for longer."],
    restore_footprint: ["Contract restore", "Brought back a smart contract's data that had expired."],
  };

  // A DeFi position's kind (the adapters' pos.type): [name, what it is].
  const POOL = "Tokens deposited in a liquidity pool, which earns a share of the trading fees.";
  const DEFI = {
    lp: ["Liquidity pool", POOL],
    amm: ["Liquidity pool", POOL],
    constant_product: ["Liquidity pool", POOL],
    concentrated_lp: ["Price-range pool", "Tokens in a liquidity pool that only trades within a price range, earning more while the price stays inside it."],
    vault: ["Vault", "Tokens deposited in a vault, which invests them for you."],
    staking: ["Staking", "Tokens locked up to earn rewards."],
    yield: ["Yield", "Tokens deposited to earn a return."],
    lending: ["Lending", "Tokens lent out in a lending market, earning interest."],
    supply: ["Lent", "Tokens lent out in a lending market, earning interest."],
    collateral: ["Collateral", "Tokens put up to back a loan. They earn interest, but can be sold off if the loan gets too large."],
    borrow: ["Borrowed", "Tokens borrowed from a lending market, which charge interest."],
    borrowing: ["Borrowed", "Tokens borrowed from a lending market, which charge interest."],
    liability: ["Borrowed", "Tokens borrowed from a lending market, which charge interest."],
    voting_lock: ["Locked", "Tokens locked for a set time, usually for voting power or rewards."],
    ice_lock: ["Locked", "AQUA locked for a set time to get ICE, Aquarius's voting token."],
    locked: ["Locked", "Tokens locked for a set time."],
    dex: ["Exchange", "Tokens in an exchange's pool or orders."],
  };

  // The (?) tips: [title, explanation].
  const TERMS = {
    memo: ["Memo", "A short note on a transaction. Exchanges use it to tell whose deposit is whose: send to an exchange without the memo it gave you and the money can get lost."],
    fee: ["Network fee", "What Stellar charges to process a transaction, paid in XLM by the wallet that made it (or one that pays for it). It's paid even if the transaction fails, and is usually a tiny fraction of a cent."],
    maxFee: ["The most it offered", "A wallet says the most it's willing to pay. The network charges only what it needs, usually the minimum, and never takes the rest."],
    reserve: ["What it can send", "Stellar keeps a minimum in every wallet: 1 XLM, plus 0.5 XLM for each token it can hold, open order, extra signer and data entry (less when another wallet pays for some of them). That part can't be sent. XLM in open orders can't be sent either until the order is filled or cancelled."],
    subentries: ["Account items", "The tokens it can hold, its open orders, extra signers and data entries. Stellar holds back 0.5 XLM of the balance for each one, plus 1 XLM for the wallet itself."],
    trustline: ["Adding a token", "A wallet has to add a token before it can hold it (Stellar calls this a trustline). Each one holds back 0.5 XLM of the balance until it's removed."],
    defi: ["DeFi", "Tokens this wallet has put to work in apps on Stellar: deposited in liquidity pools, lent, borrowed, staked or locked."],
    contractToken: ["Contract tokens", "Tokens that live in a smart contract (Stellar's Soroban) rather than as a classic Stellar asset. They don't need to be added first."],
    claimable: ["Claimable payments", "Tokens set aside for this wallet that it has to accept before they arrive. Airdrops often come this way, and so do payments to wallets that can't hold the token yet."],
    ledger: ["Block", "Stellar adds transactions in blocks it calls ledgers, one about every 5 seconds. This is the block's number."],
    operations: ["Actions", "A transaction holds up to 100 actions (Stellar calls them operations). They all take effect together, or none do."],
    hash: ["Transaction ID", "Every transaction has a unique ID (its hash). Paste it into any Stellar explorer to find the transaction."],
  };

  const words = (type) => String(type == null ? "" : type).replace(/_/g, " ").trim();
  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  const own = (map, key) => Object.prototype.hasOwnProperty.call(map, key);

  /**
   * An operation's name. `op` (a history row) refines it where the type
   * alone can't say: a converted payment a wallet sends itself is a swap,
   * and a token setting either adds a token or removes one (limit 0).
   */
  function opLabel(type, op) {
    const t = String(type == null ? "" : type);
    if (t.startsWith("path_payment") && op && op.from && op.from === op.to) return "Swap";
    if (t === "change_trust" && op && op.limit != null) return parseFloat(op.limit) > 0 ? "Added token" : "Removed token";
    if (own(OPS, t)) return OPS[t][0];
    return cap(words(t)) || "Operation";
  }

  /** What an operation does, in a sentence. */
  function opHelp(type) {
    const t = String(type == null ? "" : type);
    return own(OPS, t) ? OPS[t][1] : "";
  }

  /** The badge text as HTML: the name, with what it does and Stellar's name for it on hover. */
  function opLabelHtml(type, op) {
    const t = String(type == null ? "" : type);
    const help = opHelp(t);
    const title = `${help ? help + " " : ""}Stellar's name: ${t}.`;
    return `<span title="${esc(title)}">${esc(opLabel(t, op))}</span>`;
  }

  /** A DeFi position's kind, by name. */
  function defiLabel(type) {
    const t = String(type == null ? "" : type);
    return own(DEFI, t) ? DEFI[t][0] : cap(words(t)) || "Position";
  }

  /** What a DeFi position's kind means, in a sentence. */
  function defiHelp(type) {
    const t = String(type == null ? "" : type);
    return own(DEFI, t) ? DEFI[t][1] : "";
  }

  /** A (?) button with a term's explanation; "" for a term there's no tip for. */
  function tipHtml(term) {
    if (!own(TERMS, term)) return "";
    const [title, note] = TERMS[term];
    return `<button type="button" class="help-tip" data-defi-tip="${esc(JSON.stringify({ title, note }))}" aria-label="${esc(`${title}: ${note}`)}">?</button>`;
  }

  function esc(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  const PlainWords = { OPS, DEFI, TERMS, opLabel, opHelp, opLabelHtml, defiLabel, defiHelp, tipHtml };
  if (typeof module !== "undefined" && module.exports) module.exports = PlainWords;
  else root.PlainWords = PlainWords;
})(typeof window !== "undefined" ? window : this);
