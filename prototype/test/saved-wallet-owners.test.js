// Only the browser that saved a wallet can remove it, and a wallet stays
// tracked while any browser has it saved.
//
// The server tracks saved wallets for scheduled snapshots, one row per
// address shared by every visitor. DELETE /api/v1/wallets/:address
// untracked the address for everyone, for any caller: one visitor's
// "remove" stopped the snapshots every other visitor of that wallet had
// asked for, and a script (the same-origin check is a header) could stop
// them for any address. PATCH wrote any label onto any address, and nothing
// called it.

const { request } = require("./helpers");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const Database = require("better-sqlite3");
const { Keypair } = require("@stellar/stellar-sdk");

const historyDb = require("../lib/history-db");
const { app } = require("../server.js");

const addr = () => Keypair.random().publicKey();
const saver = () => crypto.randomBytes(16).toString("hex");
const tracked = (a) => historyDb.isTracked(a);
const savers = (a) => historyDb.db.prepare("SELECT saver FROM wallet_savers WHERE address = ? ORDER BY saver").all(a).map((r) => r.saver);

const save = (a, s, extra = {}) => request(app, "POST", "/api/v1/wallets", { body: { address: a, ...(s !== undefined && { saver: s }), ...extra } });
const remove = (a, s) => request(app, "DELETE", `/api/v1/wallets/${a}`, s === undefined ? {} : { body: { saver: s } });

test("two browsers save a wallet; it stays tracked until both have removed it", async () => {
  const a = addr(), A = saver(), B = saver();
  assert.equal((await save(a, A)).status, 200);
  assert.equal((await save(a, B)).status, 200);
  assert.deepEqual(savers(a), [A, B].sort());
  assert.equal(tracked(a), true);

  let res = await remove(a, A);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { success: true, address: a, removed: true });
  assert.equal(tracked(a), true, "B still has it saved");

  res = await remove(a, B);
  assert.equal(res.body.removed, true);
  assert.equal(tracked(a), false);
  assert.deepEqual(savers(a), []);
});

test("a browser that never saved a wallet can't stop it being tracked", async () => {
  const a = addr(), A = saver();
  await save(a, A);
  const res = await remove(a, saver());
  assert.equal(res.status, 200);
  assert.equal(res.body.removed, false);
  assert.equal(tracked(a), true);
  assert.deepEqual(savers(a), [A]);
});

test("removing needs a saver id; a malformed one is refused, on either route", async () => {
  const a = addr(), A = saver();
  await save(a, A);
  for (const bad of [undefined, "", "abc", "Z".repeat(32), A.toUpperCase(), A + "0", 12345]) {
    const res = await remove(a, bad);
    assert.equal(res.status, 400, String(bad));
    assert.equal(tracked(a), true);
  }
  const res = await save(addr(), "not-hex");
  assert.equal(res.status, 400);
  assert.match(res.body.error, /saver/);
});

test("saving without a saver (an older client) tracks it with no owner, as before; it can't be removed", async () => {
  const a = addr();
  assert.equal((await save(a)).status, 200);
  assert.equal(tracked(a), true);
  assert.deepEqual(savers(a), []);
  assert.equal((await remove(a, saver())).body.removed, false);
  assert.equal(tracked(a), true);
});

test("saving twice is one entry; saving again after removing tracks it again", async () => {
  const a = addr(), A = saver();
  await save(a, A);
  await save(a, A);
  assert.deepEqual(savers(a), [A]);
  await remove(a, A);
  assert.equal(tracked(a), false);
  await save(a, A);
  assert.equal(tracked(a), true);
  assert.deepEqual(savers(a), [A]);
});

test("the data layer checks its inputs too", () => {
  assert.throws(() => historyDb.saveWallet(addr(), "nope"), /Invalid saver id/);
  assert.throws(() => historyDb.unsaveWallet(addr(), "nope"), /Invalid saver id/);
  assert.throws(() => historyDb.unsaveWallet("not-an-address", saver()), /Invalid Stellar address/);
});

test("the migration creates wallet_savers, and running it again is harmless", () => {
  const scratch = new Database(":memory:");
  historyDb.runMigrations(scratch);
  historyDb.runMigrations(scratch);
  const cols = scratch.prepare("PRAGMA table_info(wallet_savers)").all().map((c) => c.name);
  assert.deepEqual(cols, ["address", "saver", "saved_at"]);
  scratch.close();
});

// ── The page ────────────────────────────────────────────────────────────────

test("the page keeps one saver id per browser and sends it when saving and removing", () => {
  const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
  const at = html.indexOf('const SAVER_KEY = "stellarscope.saverId";');
  assert.ok(at > 0);
  const end = html.indexOf("\n    }\n", html.indexOf("function saverId()", at)) + 6;
  const make = (localStorage) => new Function("localStorage", "crypto", `${html.slice(at, end)}\nreturn saverId;`)(localStorage, crypto.webcrypto);

  const store = new Map();
  const ls = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
  const id = make(ls)();
  assert.match(id, /^[0-9a-f]{32}$/);
  assert.equal(store.get("stellarscope.saverId"), id);
  assert.equal(make(ls)(), id, "a new page load in the same browser reuses it");
  assert.notEqual(make({ getItem: () => null, setItem: () => {} })(), id, "another browser gets its own");

  // Storage blocked: an id for this page all the same.
  const blocked = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } };
  const page = make(blocked);
  assert.match(page(), /^[0-9a-f]{32}$/);
  assert.equal(page(), page());

  assert.match(html, /body: JSON\.stringify\(\{ address, network: currentNetwork, label: label \|\| null, saver: saverId\(\) \}\)/);
  assert.match(html, /method: "DELETE",\s+headers: \{ "Content-Type": "application\/json" \},\s+body: JSON\.stringify\(\{ saver: saverId\(\) \}\)/);
});
