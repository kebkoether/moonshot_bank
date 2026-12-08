// The Transactions tab's records carry their friendly sentence: description,
// protocol and descriptionRule (lib/describe.js), in both views.

const { request } = require("./helpers");

const test = require("node:test");
const assert = require("node:assert/strict");
const { Keypair } = require("@stellar/stellar-sdk");

const { app, __setTestDeps } = require("../server.js");

const WALLET = Keypair.random().publicKey();
const OTHER = Keypair.random().publicKey();
const PAID = "GAL2IMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA2QBH";
const LOOKALIKE = "GAL2JCAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA2QBH";
const USDC = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";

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

test.beforeEach(() => {
  ops = [];
  op({ type: "payment", from: LOOKALIKE, to: WALLET, asset_type: "native", amount: "0.0100000", source_account: LOOKALIKE });
  op({ type: "payment", from: OTHER, to: WALLET, asset_type: "native", amount: "0.0000001", source_account: OTHER });
  op({ type: "path_payment_strict_send", from: WALLET, to: WALLET, amount: "215.4800000", asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC, source_amount: "200.0000000", source_asset_type: "native" });
  op({ type: "payment", from: WALLET, to: PAID, asset_type: "native", amount: "2000.0000000" });
});

async function history(query = "") {
  const res = await request(app, "GET", `/api/v1/account/${WALLET}/history?limit=30${query}`);
  assert.equal(res.status, 200, res.raw);
  return res.body;
}

test("each record has its sentence, protocol and rule", async () => {
  const { history: rows, hidden } = await history();
  assert.equal(hidden.dust, 1);
  assert.deepEqual(rows.map((r) => r.description), [
    "Possible scam: 0.01 XLM from GAL2JC...2QBH, a look-alike of GAL2IM...2QBH, an address you've paid",
    "Swapped 200 XLM for 215.48 USDC",
    "Sent 2,000 XLM to GAL2IM...2QBH",
  ]);
  assert.deepEqual(rows.map((r) => r.descriptionRule), ["lookalike-in", "swap-path", "send"]);
  for (const r of rows) assert.equal(r.protocol, null);
  // The record's own fields are still there.
  assert.equal(rows[1].type, "path_payment_strict_send");
  assert.equal(rows[0].lookalikeOf, PAID);
});

test("with hidden rows shown, dust reads as possible spam", async () => {
  const { history: rows } = await history("&all=1");
  assert.equal(rows.length, 4);
  assert.match(rows[1].description, /^Possible spam: a tiny payment of 0\.0000001 XLM from /);
  assert.equal(rows[1].descriptionRule, "spam-dust");
  assert.equal(rows[2].description, "Swapped 200 XLM for 215.48 USDC");
});
