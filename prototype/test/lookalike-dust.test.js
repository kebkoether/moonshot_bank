// A tiny XLM payment from a look-alike of an address the wallet paid is
// address poisoning, not just spam: its sentence says "Possible scam" (rule
// lookalike-in, which the Transactions tab shows in red), and plain dust
// still says "Possible spam" (spam-dust, amber).

const { request } = require("./helpers");

const test = require("node:test");
const assert = require("node:assert/strict");
const { Keypair } = require("@stellar/stellar-sdk");

const { describe } = require("../lib/describe");
const { app, __setTestDeps } = require("../server.js");

const WALLET = Keypair.random().publicKey();
const OTHER = Keypair.random().publicKey();
const PAID = "GAL2IMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA2QBH";
const LOOKALIKE = "GAL2JCAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA2QBH";
const USDC = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const SCAM = "Possible scam: a tiny payment of 0.0001 XLM from GAL2JC...2QBH, a look-alike of GAL2IM...2QBH, an address you've paid";

const said = (op, ctx = {}) => describe({ id: "1", source_account: op.from, ...op }, { address: WALLET, dustBelowXLM: 0.01, ...ctx });
const xlm = (from, amount) => ({ type: "payment", from, to: WALLET, asset_type: "native", amount });

test("a tiny payment from a look-alike reads as a possible scam; other tiny payments as possible spam", () => {
  const scam = said(xlm(LOOKALIKE, "0.0001000"), { lookalikeOf: PAID });
  assert.deepEqual([scam.text, scam.rule], [SCAM, "lookalike-in"]);

  const spam = said(xlm(OTHER, "0.0001000"));
  assert.equal(spam.rule, "spam-dust");
  assert.match(spam.text, /^Possible spam: a tiny payment of 0\.0001 XLM from G[A-Z2-7]{5}\.\.\.[A-Z2-7]{4}$/);

  // Not tiny (the threshold itself, or another asset): the look-alike sentence as before.
  const atThreshold = said(xlm(LOOKALIKE, "0.0100000"), { lookalikeOf: PAID });
  assert.deepEqual([atThreshold.text, atThreshold.rule], ["Possible scam: 0.01 XLM from GAL2JC...2QBH, a look-alike of GAL2IM...2QBH, an address you've paid", "lookalike-in"]);
  const usdc = said({ type: "payment", from: LOOKALIKE, to: WALLET, asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC, amount: "0.0001000" }, { lookalikeOf: PAID });
  assert.deepEqual([usdc.text, usdc.rule], ["Possible scam: 0.0001 USDC from GAL2JC...2QBH, a look-alike of GAL2IM...2QBH, an address you've paid", "lookalike-in"]);

  // The tab's own dust threshold still decides what is tiny.
  assert.equal(said(xlm(LOOKALIKE, "0.5000000"), { lookalikeOf: PAID, dustBelowXLM: 1 }).text,
    "Possible scam: a tiny payment of 0.5 XLM from GAL2JC...2QBH, a look-alike of GAL2IM...2QBH, an address you've paid");
});

// The history route: the wallet paid PAID, then got 0.0001 XLM from a look-alike and 0.0000001 XLM from someone else.
let ops; // newest first
function op(fields) {
  const id = String(1_000_000 - ops.length);
  ops.push({ id, paging_token: id, created_at: "2026-12-01T00:00:00Z", transaction_hash: "ab".repeat(32), source_account: WALLET, ...fields });
}

__setTestDeps({
  getHorizon: () => ({
    operations: () => ({
      forAccount: () => {
        const q = { cursor: null, limit: 10 };
        const builder = {
          order: () => builder,
          limit: (n) => { q.limit = n; return builder; },
          cursor: (c) => { q.cursor = c; return builder; },
          call: async () => {
            const start = q.cursor ? ops.findIndex((o) => o.paging_token === q.cursor) + 1 : 0;
            return { records: ops.slice(start, start + q.limit) };
          },
        };
        return builder;
      },
    }),
  }),
});

test("Transactions tab records: the look-alike's tiny payment is a possible scam, the other is possible spam", async () => {
  ops = [];
  op({ ...xlm(LOOKALIKE, "0.0001000"), source_account: LOOKALIKE });
  op({ ...xlm(OTHER, "0.0000001"), source_account: OTHER });
  op({ type: "payment", from: WALLET, to: PAID, asset_type: "native", amount: "2000.0000000" });

  const res = await request(app, "GET", `/api/v1/account/${WALLET}/history?limit=30&all=1`);
  assert.equal(res.status, 200, res.raw);
  const rows = res.body.history;
  assert.deepEqual(rows.map((r) => r.descriptionRule), ["lookalike-in", "spam-dust", "send"]);
  assert.equal(rows[0].description, SCAM);
  assert.equal(rows[0].lookalikeOf, PAID);
  assert.match(rows[1].description, /^Possible spam: a tiny payment of 0\.0000001 XLM from G[A-Z2-7]{5}\.\.\.[A-Z2-7]{4}$/);

  // Both are still among the tiny payments the default view hides.
  const plain = await request(app, "GET", `/api/v1/account/${WALLET}/history?limit=30`);
  assert.equal(plain.body.hidden.dust, 2);
  assert.deepEqual(plain.body.history.map((r) => r.descriptionRule), ["send"]);
});
