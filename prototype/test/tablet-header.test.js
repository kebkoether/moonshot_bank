// Tablets and narrow windows: the header fits.
//
// The header's one row (logo, search box, buttons, network badge) needs about
// 1,190 px with its labels on one line each, but it wrapped only at 768 px
// and below. From 769 to about 1,040 px its right end stuck out of the window
// by up to 259 px: the page could be dragged sideways, and an iPad in portrait
// (810 or 834 px) zoomed the page out, with Connect Wallet, the theme switch
// and the network badge off screen. Above that, up to about 1,190 px, the
// labels broke onto two lines ("Look Up", "+ Save", "My Portfolio", the logo).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
const css = html.slice(html.indexOf("<style"), html.indexOf("</style>"));

/** [maxWidth, body] for every `@media (max-width: Npx) { … }` block. */
function maxWidthBlocks() {
  const out = [];
  const re = /@media \(max-width: (\d+)px\) \{/g;
  for (let m; (m = re.exec(css)); ) {
    let depth = 1;
    let i = re.lastIndex;
    for (; i < css.length && depth; i++) {
      if (css[i] === "{") depth++;
      else if (css[i] === "}") depth--;
    }
    out.push([Number(m[1]), css.slice(re.lastIndex, i - 1)]);
  }
  return out;
}
const rule = (body, sel) => (new RegExp(`(^|\\n)\\s*${sel.replace(".", "\\.")}\\s*\\{([^}]*)\\}`).exec(body) || [])[2] || "";

test("up to 1,240 px the header wraps, with the search box on a row of its own", () => {
  const blocks = maxWidthBlocks().filter(([w, body]) => /flex-wrap:\s*wrap/.test(rule(body, ".header")));
  const widest = Math.max(...blocks.map(([w]) => w));
  // The one-row header needs about 1,190 px with a wallet connected (on
  // Linux's wider fallback font).
  assert.ok(widest >= 1190, `the header wraps only up to ${widest} px`);
  const [, body] = blocks.find(([w]) => w === widest);
  const search = rule(body, ".search-container");
  assert.match(search, /margin:\s*0[;\s]/);
  assert.match(search, /order:\s*3/);
  assert.match(search, /(^|[\s;])width:\s*100%/, "a row of its own");
  assert.match(search, /max-width:\s*100%/);
});

test("wider windows keep the one-row header", () => {
  const header = rule(css.replace(/@media[^{]*\{[\s\S]*?\n    \}\n/g, ""), ".header");
  assert.match(header, /display:\s*flex/);
  assert.doesNotMatch(header, /flex-wrap/);
  assert.ok(maxWidthBlocks().every(([w, body]) => w <= 1240 || !/flex-wrap/.test(rule(body, ".header"))));
});

test("the header's labels stay on one line each", () => {
  const nowrap = /(^|\n)\s*([^{}\n]+)\{\s*white-space:\s*nowrap;?\s*\}/g;
  const selectors = [];
  for (let m; (m = nowrap.exec(css.replace(/@media[^{]*\{[\s\S]*?\n    \}\n/g, ""))); ) selectors.push(...m[2].split(",").map((x) => x.trim()));
  for (const sel of [".header .logo", ".header .btn", ".header .wallet-btn", ".header .network-badge"]) {
    assert.ok(selectors.includes(sel), `${sel} doesn't wrap its text, at every width`);
  }
});
