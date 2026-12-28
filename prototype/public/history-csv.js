/**
 * History CSV: a wallet's balance changes, or every saved wallet's, as one
 * file (the "Download full history" buttons in index.html). The server reads
 * the rows from Horizon (lib/history-export.js, GET
 * /api/v1/account/:address/history/export); this builds the file from them.
 *
 * - One row per balance change, oldest first: amount signed (+ in, − out),
 *   and balance_after, the wallet's balance of that asset right after it.
 * - First, for each wallet, an "opening balance" row per asset: its balance
 *   before the wallet's first row in the file.
 * - wallet and label on every row, so files from several wallets combine.
 *   Labels are the browser's own (the saved wallet list).
 * - Labels, memos and token codes come from users and chains, so a text cell
 *   can't start a spreadsheet formula.
 * - description: what happened, in one plain sentence (lib/describe-row.js).
 *   Transfers between the user's own saved wallets say so here ("Sent 500
 *   USDC to your own wallet Savings (GDQCD6...WMOG)"): saved wallets live in
 *   the browser.
 *
 * Plain script, no dependencies: the page loads it with <script src>, and the
 * tests require() it.
 */
(function (root) {
  // The server's columns, with label after wallet.
  const COLUMNS = [
    "date_utc", "wallet", "label", "type", "direction", "amount", "asset", "asset_id", "balance_after",
    "counterparty", "operation_type", "memo", "transaction_hash", "operation_id", "notes", "description",
  ];
  // Numbers: written as they are (a text cell would get a ' before a minus).
  const NUMBERS = new Set(["amount", "balance_after"]);

  /** A text cell: never the start of a formula (=, +, -, @, tab, CR). */
  function text(v) {
    const s = v == null ? "" : String(v);
    return /^[=+\-@\t\r]/.test(s) ? "'" + s : s;
  }

  function quote(cell) {
    const s = String(cell);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  /**
   * One wallet's export from the server ({ columns, rows: [[...]] }) as row
   * objects, with its label.
   */
  function rowsOf(wallet) {
    const cols = wallet.columns || [];
    const rows = (wallet.rows || []).map((r) => {
      const o = { label: wallet.label || "" };
      cols.forEach((c, i) => { o[c] = r[i]; });
      return o;
    });
    // Its opening balances, dated with its first row so they sort just before it.
    const opening = (wallet.openingBalances || []).map((b) => ({
      date_utc: wallet.from || "", wallet: wallet.address || "", label: wallet.label || "",
      type: "opening balance", asset: b.asset, asset_id: b.asset_id, balance_after: b.balance,
      notes: b.balance === "" ? "unknown: the balance moved while the file was being made" : "before the first row of this wallet in the file",
      description: b.balance === "" ? "Opening balance: unknown, it moved while the file was being made" : "Opening balance, before this wallet's first row in the file",
    }));
    return [...opening, ...rows];
  }

  // Sentences that name the row's counterparty by its short address
  // (lib/describe.js). A look-alike warning is left as it is: there the
  // address is the point.
  const OWN_RULES = new Set([
    "send", "send-path", "receive", "receive-path", "token-transfer", "opened", "fund", "merge-out", "merge-in", "spam-dust",
  ]);
  const short = (a) => (a && a.length > 12 ? `${a.slice(0, 6)}...${a.slice(-4)}` : String(a || ""));

  /** A transfer with another of the user's saved wallets: "… to your own wallet Savings (GDQCD6...WMOG)". */
  function nameOwnWallet(r, own) {
    if (!r.description || !OWN_RULES.has(r.description_rule)) return;
    if (!r.counterparty || r.counterparty === r.wallet || !own.has(r.counterparty)) return;
    const s = short(r.counterparty);
    const label = own.get(r.counterparty);
    const name = `your own wallet ${label ? `${label} ` : ""}(${s})`;
    // split/join, not replace: a label's "$&" stays as it is.
    const text = r.description.split(s).join(name);
    r.description = text.charAt(0).toUpperCase() + text.slice(1);
  }

  /**
   * The CSV for one or more wallets' exports: [{ label?, columns, rows }].
   * Oldest first across wallets; each wallet's rows keep their order.
   * ownWallets: the user's saved wallets ([{ address, label }]), named in
   * the descriptions of transfers between them.
   */
  function build(wallets, { ownWallets = [] } = {}) {
    const own = new Map((ownWallets || []).filter((w) => w && w.address).map((w) => [w.address, w.label || ""]));
    const rows = [];
    for (const w of wallets) if (w && w.rows) rows.push(...rowsOf(w));
    for (const r of rows) nameOwnWallet(r, own);
    // Stable: rows of one wallet at the same second stay in order.
    rows.sort((a, b) => (a.date_utc < b.date_utc ? -1 : a.date_utc > b.date_utc ? 1 : 0));
    const lines = [COLUMNS.join(",")];
    for (const r of rows) {
      lines.push(COLUMNS.map((c) => quote(NUMBERS.has(c) ? (r[c] == null ? "" : r[c]) : text(r[c]))).join(","));
    }
    return lines.join("\r\n") + "\r\n";
  }

  function fileName(address, from, to) {
    const d = (iso) => (iso ? String(iso).slice(0, 10).replace(/-/g, "") : "none");
    return `stellarscope-history-${address ? address.slice(0, 8) : "all-wallets"}-${d(from)}-${d(to)}.csv`;
  }

  const day = (iso) => (iso ? String(iso).slice(0, 10) : "");
  const nameOf = (w) => w.label || `${w.address.slice(0, 4)}…${w.address.slice(-4)}`;
  const n = (x) => Number(x).toLocaleString("en-US");

  /**
   * What the page says after a download. `results`: one per wallet, either
   * the server's export ({ address, label, rows, complete, limit, from, to,
   * startsAtCreation, missingOperations }) or { address, label, error }.
   */
  function summary(results) {
    const ok = results.filter((r) => !r.error);
    const failed = results.filter((r) => r.error);
    const rows = ok.reduce((t, r) => t + (r.rows ? r.rows.length : 0), 0);
    const froms = ok.map((r) => r.from).filter(Boolean).sort();
    const tos = ok.map((r) => r.to).filter(Boolean).sort();
    const range = rows ? `, ${day(froms[0])} to ${day(tos[tos.length - 1])}` : "";
    const single = results.length === 1;
    const parts = [`Downloaded ${n(rows)} row${rows === 1 ? "" : "s"}${single ? "" : ` from ${n(ok.length)} wallet${ok.length === 1 ? "" : "s"}`}${range}.`];

    const cut = ok.filter((r) => !r.complete && r.rows && r.rows.length);
    const why = (r) => (r.limit === "row limit" ? "the newest 10,000 rows or so"
      : r.limit === "Horizon error" ? "Horizon stopped answering partway"
        : "as far back as it could read in time");
    if (single && cut.length) {
      parts.push(`That's ${why(cut[0])}: older history isn't in the file.`);
    } else if (cut.length) {
      parts.push(`Not the whole history for ${cut.map((r) => `${nameOf(r)} (${why(r)}, from ${day(r.from)})`).join("; ")}.`);
    }

    const late = ok.filter((r) => r.complete && !r.startsAtCreation && r.rows && r.rows.length);
    if (single && ok.length && ok[0].complete && ok[0].rows && ok[0].rows.length) {
      parts.push(ok[0].startsAtCreation ? "The whole history, from the account's creation."
        : `Horizon doesn't keep this wallet's history before ${day(ok[0].from)}.`);
    } else if (late.length) {
      const starts = [...new Set(late.map((r) => day(r.from)))];
      parts.push(late.length === ok.length && starts.length === 1
        ? `Horizon doesn't keep their history before ${starts[0]}.`
        : `Horizon doesn't keep older history for ${late.map((r) => `${nameOf(r)} (from ${day(r.from)})`).join(", ")}.`);
    }

    const missing = ok.filter((r) => r.missingOperations > 0);
    for (const r of missing) {
      const m = r.missingOperations;
      parts.push(`Horizon couldn't list ${single ? "the wallet's" : `${nameOf(r)}'s`} operations, so ${n(m)} of ${single ? "the" : "its"} rows ${m === 1 ? "has" : "have"} no counterparty.`);
    }
    const assets = (list) => list.map((b) => b.asset).join(", ");
    for (const r of ok.filter((r) => r.balancesMoved && r.balancesMoved.length)) {
      parts.push(`${single ? "The wallet's" : `${nameOf(r)}'s`} ${assets(r.balancesMoved)} balance changed while the file was being made, so its balance_after is blank. Download again for it.`);
    }
    for (const r of ok.filter((r) => r.openingCheck && r.openingCheck.length)) {
      parts.push(`From ${single ? "the account's" : `${nameOf(r)}'s`} creation every balance should start at 0, but ${r.openingCheck.map((b) => `${b.asset} starts at ${b.balance}`).join(", ")}: a change is missing from the file.`);
    }
    if (failed.length) {
      for (const r of failed) parts.push(`Not in the file: ${nameOf(r)}. ${r.error}`);
    }
    return parts.join(" ");
  }

  const HistoryCsv = { build, fileName, summary, COLUMNS };
  if (typeof module !== "undefined" && module.exports) module.exports = HistoryCsv;
  else root.HistoryCsv = HistoryCsv;
})(typeof window !== "undefined" ? window : this);
