/**
 * A looked-up wallet lives in the page address: #/account/G…, and a
 * looked-up transaction: #/tx/<hash>.
 *
 * Looking a wallet up used to leave the address bar at the home page, so a
 * refresh lost the wallet, a link to it couldn't be shared, and Back didn't
 * return to it. Now a lookup adds #/account/{address} to the history, and
 * opening that URL (or going Back or Forward to it) loads the wallet.
 *
 * Plain script, no dependencies: the page loads it with <script src>, and the
 * tests require() it.
 */
(function (root) {
  const ADDRESS = /^G[A-Z2-7]{55}$/;
  const PREFIX = "#/account/";
  const TX = /^[0-9a-f]{64}$/;
  const TX_PREFIX = "#/tx/";

  /** The wallet address in a location hash, or null. Only a well-formed G… address counts. */
  function accountFromHash(hash) {
    if (typeof hash !== "string" || !hash.startsWith(PREFIX)) return null;
    const address = hash.slice(PREFIX.length);
    return ADDRESS.test(address) ? address : null;
  }

  /** The hash for a wallet, or null if `address` isn't a well-formed G… address. */
  function hashForAccount(address) {
    const a = typeof address === "string" ? address.trim() : "";
    return ADDRESS.test(a) ? PREFIX + a : null;
  }

  /** The transaction hash in a location hash (64 hex digits, lower case), or null. */
  function txFromHash(hash) {
    if (typeof hash !== "string" || !hash.startsWith(TX_PREFIX)) return null;
    const h = hash.slice(TX_PREFIX.length).toLowerCase();
    return TX.test(h) ? h : null;
  }

  /** The location hash for a transaction, or null if `hash` isn't a transaction hash (64 hex digits, any case). */
  function hashForTx(hash) {
    const h = typeof hash === "string" ? hash.trim().toLowerCase() : "";
    return TX.test(h) ? TX_PREFIX + h : null;
  }

  /**
   * How to move the address bar from `fromHash` to `toHash` when the page
   * switches view: "none" if it's already there; "push" when leaving a
   * wallet or a transaction, so Back returns to it; otherwise "replace", as
   * the page tabs always did (switching tabs doesn't add history entries).
   */
  function historyAction(fromHash, toHash) {
    const from = fromHash || "";
    const to = toHash || "";
    if (from === to) return "none";
    return accountFromHash(from) || txFromHash(from) ? "push" : "replace";
  }

  const WalletUrl = { accountFromHash, hashForAccount, txFromHash, hashForTx, historyAction };
  if (typeof module !== "undefined" && module.exports) module.exports = WalletUrl;
  else root.WalletUrl = WalletUrl;
})(typeof window !== "undefined" ? window : this);
