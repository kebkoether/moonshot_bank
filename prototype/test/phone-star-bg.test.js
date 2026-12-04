// Phones: no star background.
//
// The background layer (.space-bg: 42 twinkling stars and the two M25
// star-cluster images) is a fixed layer at z-index 0, and the page's content
// isn't positioned, so the layer is drawn above the content. On a phone's
// narrow screen the stars land on the text and the images on the tabs.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
const css = html.slice(html.indexOf("<style"), html.indexOf("</style>"));

/** Every `@media (max-width: 600px) { … }` block's body, by matching braces. */
function phoneBlocks() {
  const out = [];
  const re = /@media \(max-width: 600px\) \{/g;
  for (let m; (m = re.exec(css)); ) {
    let depth = 1;
    let i = m.index + m[0].length;
    for (; i < css.length && depth; i++) {
      if (css[i] === "{") depth++;
      else if (css[i] === "}") depth--;
    }
    out.push(css.slice(m.index + m[0].length, i - 1));
  }
  return out;
}

const HIDE = /(^|[\s}])\.space-bg\s*\{\s*display:\s*none;?\s*\}/;

test("on a phone (600 px and narrower) the star background isn't shown", () => {
  const blocks = phoneBlocks();
  assert.ok(blocks.length > 0);
  assert.equal(blocks.filter((b) => HIDE.test(b)).length, 1, "one phone rule hides .space-bg");
});

test("wider screens keep it: the rule is only inside the phone block, and the layer is still on the page", () => {
  let outside = css;
  for (const b of phoneBlocks()) outside = outside.replace(b, "");
  // A rule for the light theme alone is about the theme, not screen width.
  outside = outside.replace(/:root\[data-theme="light"\][^{]*\{[^}]*\}/g, "");
  assert.doesNotMatch(outside, HIDE);
  assert.doesNotMatch(outside, /\.space-bg[^{]*\{[^}]*(display:\s*none|visibility:\s*hidden)/);
  const layer = html.slice(html.indexOf('<div class="space-bg"'), html.indexOf("</div>", html.indexOf('<div class="space-bg"')));
  assert.equal((layer.match(/class="star"/g) || []).length, 42);
  assert.match(layer, /src="\/M25_63\.webp"/);
  assert.match(layer, /src="\/M25_15\.webp"/);
});
