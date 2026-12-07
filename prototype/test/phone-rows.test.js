// Phones: a wallet's token rows and claimable rows fit the screen.
//
// On main, at 320 px wide, a long balance pushed token rows past the screen
// (13 px with real wallets) and a claimable amount pushed its row 32 px
// past. With long names and numbers, token rows overflowed at every phone
// width up to 414 px.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
const css = html.slice(html.indexOf("<style"), html.indexOf("</style>"));

/** The phone block: the `@media (max-width: 600px)` block with the History rows. */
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

test("token rows: the asset column gives way, the numbers stay whole", () => {
  const phone = phoneBlock();
  // The asset column can shrink to nothing, and has the larger share.
  assert.match(decl(phone, ".token-list .token-row"), /grid-template-columns:\s*minmax\(0,\s*3fr\)\s+1fr\s+1fr/);
  // The name and issuer's box can shrink inside the asset column.
  assert.match(decl(phone, ".token-list .token-info > div"), /min-width:\s*0/);
  // They wrap between words as before; only a word too long ends in "…".
  // (No nowrap: that cut issuers from 360 to 600 px wide.)
  const cut = decl(phone, ".token-list .token-name, .token-list .token-issuer");
  assert.match(cut, /overflow:\s*hidden/, "name and issuer cut");
  assert.match(cut, /text-overflow:\s*ellipsis/);
  assert.doesNotMatch(cut, /white-space:\s*nowrap/);
  // break-word, not anywhere: anywhere would let the grid squeeze the numbers
  // and wrap a balance that fits.
  const nums = decl(phone, ".token-list .token-balance, .token-list .token-value");
  assert.match(nums, /overflow-wrap:\s*break-word/);
  assert.doesNotMatch(css.slice(css.indexOf(phone)), /\.token-(balance|value)[^{]*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(decl(phone, ".token-list .token-balance-sub"), /white-space:\s*nowrap/);
});

test("token rows: only the Tokens tabs change, not time travel", () => {
  // Every phone rule for a token row's parts is inside .token-list.
  const tokenRules = rulesOf(phoneBlock()).filter(([sel]) => /\.token-/.test(sel));
  assert.ok(tokenRules.length >= 6);
  for (const [sel] of tokenRules) {
    for (const part of sel.split(",")) assert.match(part.trim(), /^\.token-list /, part);
  }
  // The wallet's and My Portfolio's Tokens tabs draw their rows in a
  // .token-list; time travel draws its rows (name and balance stacked) in a
  // plain card.
  const fn = (name) => html.slice(html.indexOf(`function ${name}(`), html.indexOf("\n    }\n", html.indexOf(`function ${name}(`)));
  assert.match(fn("renderTokens"), /<div class="token-list">/);
  assert.match(html, /currentAggTab === "tokens"[\s\S]{0,400}<div class="token-list">/);
  assert.doesNotMatch(fn("renderTimeTravelContent"), /token-list/);
  assert.doesNotMatch(fn("renderTimeTravelDefi"), /token-list/);
  assert.match(fn("renderTimeTravelContent"), /class="token-row"/);
});

test("claimable rows: asset and amount on one line, when below", () => {
  const phone = phoneBlock();
  assert.match(decl(phone, ".claim-row"), /grid-template-columns:\s*minmax\(0,\s*1fr\)\s+fit-content\(50%\)/);
  const when = decl(phone, ".claim-row > :nth-child(2)");
  assert.match(when, /grid-row:\s*2/);
  assert.match(when, /grid-column:\s*1\s*\/\s*-1/);
  const amount = decl(phone, ".claim-amount");
  assert.match(amount, /grid-row:\s*1/);
  assert.match(amount, /grid-column:\s*2/);
  assert.match(amount, /overflow-wrap:\s*anywhere/);
  // "from" and the sponsor's address wrap apart; only an address too long ends in "…".
  const sponsor = decl(phone, ".claim-sponsor");
  assert.match(sponsor, /text-overflow:\s*ellipsis/);
  assert.doesNotMatch(sponsor, /white-space:\s*nowrap/);
  // The row's second child is still the "when" text (the page's markup).
  assert.match(html, /<div class="claim-row">\s*<div>\s*<div class="claim-asset">[^\n]*\n[^\n]*\n\s*<\/div>\s*<div style=[^\n]*>\s*\$\{claimText\(cb\.claim\)\}[^\n]*\s*<\/div>\s*<div class="claim-amount">/);
});

test("wider screens keep their layout", () => {
  // Rules outside any @media block.
  const top = css.replace(/@media[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, "").replace(/^[^]*?<style[^>]*>/, "");
  assert.match(decl(top, ".token-row"), /grid-template-columns:\s*2fr 1fr 1fr 1fr/);
  assert.match(decl(top, ".claim-row"), /grid-template-columns:\s*1fr 1fr auto/);
  assert.match(decl(top, ".token-icon"), /width:\s*40px/);
  assert.doesNotMatch(decl(top, ".token-name"), /ellipsis/);
  // Only the phone block changes the claimable row's grid.
  const claimGrids = rulesOf(css.replace(/@media \(max-width: 600px\) \{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, ""))
    .filter(([s, b]) => s.split(",").some((x) => x.trim() === ".claim-row") && /grid-template-columns/.test(b));
  assert.equal(claimGrids.length, 1);
});
