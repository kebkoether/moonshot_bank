/**
 * A Stellar account address: G…, 56 characters, with a valid checksum.
 *
 * Most routes that take an :address checked nothing, and the wallet route
 * checked only the characters (/^G[A-Z2-7]{55}$/). A one-character typo passes
 * that pattern. Horizon answers it "400 Bad Request", and the routes turned
 * that into a 500 ("Failed to fetch account data"), as if the server were
 * down. The history database's routes answered an empty 200 for anything.
 */
const { StrKey } = require("@stellar/stellar-sdk");

function isAccountAddress(s) {
  return StrKey.isValidEd25519PublicKey(s);
}

/** Middleware for a path with an :address: a 400 unless it's an account address. */
function requireAccountAddress(req, res, next) {
  if (!isAccountAddress(req.params.address)) {
    return res.status(400).json({ error: "Invalid Stellar address" });
  }
  next();
}

module.exports = { isAccountAddress, requireAccountAddress };
