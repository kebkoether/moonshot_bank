// Phones: a contract call's row in the Transactions tab keeps room for its
// details.
//
// On main, the amount's column took all the width the amount wanted. A
// contract call's amount ("−1464.5537985 AQUA · −0.2244090 sUSD") is about
// 290 px, so on a 390 px phone the details ("Called deposit_position on
// CD74JD...7CHC") had 13 to 22 px, one or two letters a line, up to 30 lines
// tall; at 320 and 360 px, none. The type badge ran into the amount.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
const css = html.slice(html.indexOf("<style"), html.indexOf("</style>"));

/** The body of the `@media (max-width: 600px)` block with the History rows. */
function phoneBlock() {
  const re = /@media \(max-width: 600px\) \{/g;
  for (let m; (m = re.exec(css)); ) {
    let depth = 1;
    let i = re.lastIndex;
    for (; i < css.length && depth; i++) {
      if (css[i] === "{") depth++;
      else if (css[i] === "}") depth--;
    }
    const body = css.slice(re.lastIndex, i - 1);
    if (body.includes(".tx-row")) return body;
  }
  assert.fail("no phone block");
}
/** Top-level rules of a block, as [selector, declarations], comments removed. */
const rulesOf = (body) =>
  [...body.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => [m[1].trim(), m[2]]);
/** The declarations of the rule with exactly this selector. */
const decl = (body, sel) => (rulesOf(body).find(([s]) => s === sel) || [])[1] || "";

test("the amount's column is half the row at most; the details' column can't be squeezed out by it", () => {
  const cols = /grid-template-columns:\s*minmax\(0,\s*1fr\)\s+fit-content\((\d+)%\)/.exec(decl(phoneBlock(), ".tx-row"));
  assert.ok(cols, "the type and details column, then the amount and time column, at most a share of the row");
  assert.ok(Number(cols[1]) <= 50, `the amount's column at most half the row, not ${cols[1]}%`);
  // The rest of the phone layout is as it was: details and time below.
  const phone = phoneBlock();
  assert.match(decl(phone, ".tx-details"), /grid-row:\s*2;\s*grid-column:\s*1;/);
  assert.match(decl(phone, ".tx-time"), /grid-row:\s*2;\s*grid-column:\s*2;/);
});

test("an amount wraps between words only: a number never breaks", () => {
  // "anywhere" or "break-all" would let the column squeeze the amount and
  // split "−1464.5537985" across lines.
  for (const [sel, body] of rulesOf(css.replace(/@media[^{]*\{/g, ""))) {
    if (!/\.tx-amount/.test(sel)) continue;
    assert.doesNotMatch(body, /overflow-wrap:\s*anywhere|word-break:\s*break-all/, sel);
  }
});

test("wider screens keep their four columns", () => {
  const top = css.slice(0, css.indexOf("@media"));
  assert.match(decl(top, ".tx-row"), /grid-template-columns:\s*120px 1fr 1fr auto/);
});
