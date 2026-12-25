// The "Download full history" file, built in the page from the server's rows
// (public/history-csv.js): one wallet's, or every saved wallet's in one file
// from All Wallets, with each wallet's label on its rows.

const test = require("node:test");
const assert = require("node:assert/strict");

const C = require("../public/history-csv.js");
const { COLUMNS: SERVER_COLUMNS, JSON_COLUMNS } = require("../lib/history-export.js");
const fs = require("fs");
const path = require("path");

const A = "GCTSFIICPYZW2R6HWA25IWDHQYSFBJJUAXVYHGUQ7K64G54ZQ6OOJUF6";
const B = "GDQCD6CECHJZRSX5LYRM4LAQ3HVK7WOPV2NO5KC7NFJTXB5CF3BIWMOG";

/** A wallet's export as the server sends it: rows as arrays in `columns` order. */
function exported(address, rows, meta = {}) {
  const columns = JSON_COLUMNS;
  const full = rows.map((r) => ({
    wallet: address, direction: String(r.amount).startsWith("-") ? "out" : "in", asset: "XLM", asset_id: "native",
    counterparty: "", operation_type: "payment", memo: "", transaction_hash: "", operation_id: "", notes: "", type: "payment", ...r,
  }));
  return {
    address, columns, rows: full.map((r) => columns.map((c) => r[c])),
    complete: true, limit: null, startsAtCreation: true, missingOperations: 0,
    from: full.length ? full[0].date_utc : null, to: full.length ? full[full.length - 1].date_utc : null, ...meta,
  };
}

const parse = (csv) => csv.trimEnd().split("\r\n");

test("the file has the server's columns, with the wallet's label after the wallet", () => {
  assert.deepEqual(C.COLUMNS.filter((c) => c !== "label"), SERVER_COLUMNS);
  assert.equal(C.COLUMNS.indexOf("label"), C.COLUMNS.indexOf("wallet") + 1);
});

test("several wallets in one file, oldest first; each keeps its own order within a second", () => {
  const a = { ...exported(A, [
    { date_utc: "2026-01-01T00:00:05Z", amount: "-0.0000100", type: "network fee" },
    { date_utc: "2026-01-01T00:00:05Z", amount: "-5.0000000" },
    { date_utc: "2026-01-03T00:00:00Z", amount: "1.0000000" },
  ]), label: "Wave ops" };
  const b = { ...exported(B, [{ date_utc: "2026-01-02T00:00:00Z", amount: "5.0000000", counterparty: A }]), label: "" };
  const lines = parse(C.build([a, b]));
  assert.equal(lines[0], C.COLUMNS.join(","));
  assert.deepEqual(lines.slice(1).map((l) => l.split(",").slice(0, 6).join(" ")), [
    `2026-01-01T00:00:05Z ${A} Wave ops network fee out -0.0000100`,
    `2026-01-01T00:00:05Z ${A} Wave ops payment out -5.0000000`,
    `2026-01-02T00:00:00Z ${B}  payment in 5.0000000`,
    `2026-01-03T00:00:00Z ${A} Wave ops payment in 1.0000000`,
  ]);
});

test("no cell a spreadsheet would run as a formula; amounts stay numbers", () => {
  const w = { ...exported(A, [{ date_utc: "2026-01-01T00:00:00Z", amount: "-1.0000000", memo: '=HYPERLINK("http://x","y"), ok' }]), label: "+1 cash" };
  const line = parse(C.build([w]))[1];
  assert.ok(line.includes(",-1.0000000,"), "an amount stays a number");
  assert.ok(line.includes(`"'=HYPERLINK(""http://x"",""y""), ok"`), "a memo can't be a formula");
  assert.ok(line.includes(",'+1 cash,"), "nor a label");
});

test("file names: one wallet, or all wallets, with the dates covered", () => {
  assert.equal(C.fileName(A, "2025-09-21T22:06:11Z", "2026-11-05T23:14:01Z"), "stellarscope-history-GCTSFIIC-20250921-20261105.csv");
  assert.equal(C.fileName(null, "2025-09-21T00:00:00Z", "2026-11-06T00:00:00Z"), "stellarscope-history-all-wallets-20250921-20261106.csv");
});

// ── What the page says after a download ─────────────────────────────────────

const day = (d) => ({ date_utc: `${d}T00:00:00Z`, amount: "1.0000000" });

test("one wallet: whole history, history older than Horizon keeps, or cut at a limit", () => {
  assert.equal(C.summary([exported(A, [day("2026-07-08"), day("2026-11-06")])]),
    "Downloaded 2 rows, 2026-07-08 to 2026-11-06. The whole history, from the account's creation.");
  assert.equal(C.summary([exported(A, [day("2025-09-21"), day("2026-11-05")], { startsAtCreation: false })]),
    "Downloaded 2 rows, 2025-09-21 to 2026-11-05. Horizon doesn't keep this wallet's history before 2025-09-21.");
  assert.equal(C.summary([exported(A, [day("2026-11-05")], { complete: false, limit: "row limit", startsAtCreation: false, missingOperations: 1 })]),
    "Downloaded 1 row, 2026-11-05 to 2026-11-05. That's the newest 10,000 rows or so: older history isn't in the file. " +
    "Horizon couldn't list the wallet's operations, so 1 of the rows has no counterparty.");
});

test("all wallets: the rows and dates overall, then each wallet that isn't whole, and any that couldn't be read", () => {
  const results = [
    { ...exported(A, [day("2025-09-21"), day("2026-11-01")], { startsAtCreation: false }), label: "Wave ops" },
    { ...exported(B, [day("2026-10-01"), day("2026-11-06")], { complete: false, limit: "time limit", startsAtCreation: false }), label: "JST" },
    { address: "GBOGVS7QHKU2HJUWIEKFOXJD5ZHXHI5OZJWX2Y4YKOK7PZ6NLBL3RO2G", label: "", error: "Couldn't read the history from Horizon. Try again in a minute." },
  ];
  assert.equal(C.summary(results),
    "Downloaded 4 rows from 2 wallets, 2025-09-21 to 2026-11-06. " +
    "Not the whole history for JST (as far back as it could read in time, from 2026-10-01). " +
    "Horizon doesn't keep older history for Wave ops (from 2025-09-21). " +
    "Not in the file: GBOG…RO2G. Couldn't read the history from Horizon. Try again in a minute.");

  // Every wallet older than Horizon's history: said once.
  assert.equal(C.summary([
    { ...exported(A, [day("2025-09-21")], { startsAtCreation: false }), label: "a" },
    { ...exported(B, [day("2025-09-21")], { startsAtCreation: false }), label: "b" },
  ]), "Downloaded 2 rows from 2 wallets, 2025-09-21 to 2025-09-21. Horizon doesn't keep their history before 2025-09-21.");
});

// ── Running and opening balances ────────────────────────────────────────────

test("each wallet's opening balances come first, then its rows, each with the balance after it", () => {
  const a = { ...exported(A, [
    { date_utc: "2026-01-02T00:00:00Z", amount: "-5.0000000", balance_after: "95.0000000" },
    { date_utc: "2026-01-04T00:00:00Z", amount: "1.0000000", balance_after: "96.0000000" },
  ], { openingBalances: [{ asset: "XLM", asset_id: "native", balance: "100.0000000" }, { asset: "USDC", asset_id: "GA5Z", balance: "-0.0000001" }] }), label: "Ops" };
  const b = { ...exported(B, [{ date_utc: "2026-01-03T00:00:00Z", amount: "2.0000000", balance_after: "2.0000000" }],
    { openingBalances: [{ asset: "XLM", asset_id: "native", balance: "0.0000000" }] }) };
  const lines = parse(C.build([a, b]));
  const col = (line, name) => line.split(",")[C.COLUMNS.indexOf(name)];
  assert.deepEqual(lines.slice(1).map((l) => [col(l, "date_utc").slice(0, 10), col(l, "wallet").slice(0, 4), col(l, "type"), col(l, "asset"), col(l, "amount"), col(l, "balance_after")]), [
    ["2026-01-02", "GCTS", "opening balance", "XLM", "", "100.0000000"],
    ["2026-01-02", "GCTS", "opening balance", "USDC", "", "-0.0000001"], // a number: no ' before the minus
    ["2026-01-02", "GCTS", "payment", "XLM", "-5.0000000", "95.0000000"],
    ["2026-01-03", "GDQC", "opening balance", "XLM", "", "0.0000000"],
    ["2026-01-03", "GDQC", "payment", "XLM", "2.0000000", "2.0000000"],
    ["2026-01-04", "GCTS", "payment", "XLM", "1.0000000", "96.0000000"],
  ]);
  assert.equal(col(lines[1], "label"), "Ops");
});

test("no opening balances (the server couldn't read the balances): just the rows", () => {
  const lines = parse(C.build([exported(A, [{ date_utc: "2026-01-02T00:00:00Z", amount: "1.0000000", balance_after: "" }], { openingBalances: null })]));
  assert.equal(lines.length, 2);
});

test("the page says when a balance moved during the download, or doesn't add up from the account's creation", () => {
  const moved = exported(A, [day("2026-11-06")], { balancesMoved: [{ asset: "USDC", asset_id: "GA5Z" }] });
  assert.match(C.summary([moved]), /The wallet's USDC balance changed while the file was being made, so its balance_after is blank\. Download again for it\.$/);
  const off = exported(A, [day("2026-11-06")], { openingCheck: [{ asset: "AQUA", asset_id: "GBNZ", balance: "5.0000000" }] });
  assert.match(C.summary([off]), /From the account's creation every balance should start at 0, but AQUA starts at 5\.0000000: a change is missing from the file\.$/);
});

const C3 = "GAMRXLLH7C4OXRFAOAXBZRDGHC2JAKIDYHS3F55FNHXGBAEP57KFGZLJ";
const shortOf = (a) => `${a.slice(0, 6)}...${a.slice(-4)}`;

test("transfers between the user's own wallets say so; a look-alike warning and other addresses are left as they are", () => {
  const row = (date, amount, counterparty, description, rule) => ({ date_utc: date, amount, counterparty, description, description_rule: rule });
  const a = { ...exported(A, [
    row("2026-01-01T00:00:01Z", "-500.0000000", B, `Sent 500 USDC to ${shortOf(B)}`, "send"),
    row("2026-01-01T00:00:02Z", "13.0000000", B, `Received 13 XLM from ${shortOf(B)}`, "receive"),
    row("2026-01-01T00:00:03Z", "3.0000000", B, `${shortOf(B)} closed its wallet and moved its 3 XLM here`, "merge-in"),
    row("2026-01-01T00:00:04Z", "-1.0000000", B, `Sent 1 XLM to ${shortOf(B)}. Check this address: it looks like ${shortOf(C3)}, which you've also paid`, "lookalike-out"),
    row("2026-01-01T00:00:05Z", "-2.0000000", C3, `Sent 2 XLM to ${shortOf(C3)}`, "send"),
  ]), label: "Main" };
  const b = { ...exported(B, [
    row("2026-01-01T00:00:06Z", "500.0000000", A, `Received 500 USDC from ${shortOf(A)}`, "receive"),
    row("2026-01-01T00:00:07Z", "1.0000000", A, `Possible scam: 1 XLM from ${shortOf(A)}, a look-alike of ${shortOf(C3)}, an address you've paid`, "lookalike-in"),
  ]), label: "" };
  const own = [{ address: A, label: "Main" }, { address: B, label: "Savings $& $1" }];
  const desc = (csv) => parse(csv).slice(1).map((l) => l.split(",").slice(C.COLUMNS.indexOf("description")).join(","));
  assert.deepEqual(desc(C.build([a, b], { ownWallets: own })), [
    `Sent 500 USDC to your own wallet Savings $& $1 (${shortOf(B)})`,
    `Received 13 XLM from your own wallet Savings $& $1 (${shortOf(B)})`,
    `Your own wallet Savings $& $1 (${shortOf(B)}) closed its wallet and moved its 3 XLM here`,
    `"Sent 1 XLM to ${shortOf(B)}. Check this address: it looks like ${shortOf(C3)}, which you've also paid"`,
    `Sent 2 XLM to ${shortOf(C3)}`,
    `Received 500 USDC from your own wallet Main (${shortOf(A)})`,
    `"Possible scam: 1 XLM from ${shortOf(A)}, a look-alike of ${shortOf(C3)}, an address you've paid"`,
  ]);
  // A saved wallet with no label; and no saved wallets at all.
  assert.equal(desc(C.build([a], { ownWallets: [{ address: B, label: "" }] }))[0], `Sent 500 USDC to your own wallet (${shortOf(B)})`);
  assert.equal(desc(C.build([a]))[0], `Sent 500 USDC to ${shortOf(B)}`);
});

test("the description is the file's last column, opening balances have one, and the page passes its saved wallets", () => {
  assert.equal(C.COLUMNS[C.COLUMNS.length - 1], "description");
  assert.ok(!C.COLUMNS.includes("description_rule"), "the rule isn't in the file");
  const w = { ...exported(A, [{ date_utc: "2026-01-02T00:00:00Z", amount: "1.0000000", description: "Received 1 XLM", description_rule: "plain" }], {
    openingBalances: [{ asset: "XLM", asset_id: "native", balance: "5.0000000" }, { asset: "USDC", asset_id: "GA5Z", balance: "" }],
  }), label: "Main" };
  const lines = parse(C.build([w]));
  assert.ok(lines[1].endsWith(",Opening balance, before this wallet's first row in the file") || lines[1].endsWith(`,"Opening balance, before this wallet's first row in the file"`), lines[1]);
  assert.ok(lines[2].endsWith(`,"Opening balance: unknown, it moved while the file was being made"`), lines[2]);
  assert.ok(lines[3].endsWith(",Received 1 XLM"), lines[3]);
  const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
  assert.match(html, /HistoryCsv\.build\(\[result\], \{ ownWallets: loadWalletListLocal\(\) \}\)/);
  assert.match(html, /HistoryCsv\.build\(ok, \{ ownWallets: loadWalletListLocal\(\) \}\)/);
});
