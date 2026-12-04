// The light theme: no star background.
//
// The background layer (.space-bg: 42 white stars and the two M25
// star-cluster images, blended with "screen") is drawn above the content. In
// the light theme the stars don't show on the light page, and the images
// come out as grey fog over the wallet's buttons and cards.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
const css = html.slice(html.indexOf("<style"), html.indexOf("</style>"));
const rules = (sel) => css.split(/\n/).filter((l) => l.includes(sel) && /\.space-bg\s*\{[^}]*display:\s*none/.test(l));

/** The stylesheet without its @media blocks (for screen sizes, not themes). */
function withoutMedia(text) {
  const re = /@media[^{]*\{/g;
  let out = "";
  let i = 0;
  for (let m; (m = re.exec(text)); ) {
    out += text.slice(i, m.index);
    let depth = 1;
    let j = re.lastIndex;
    for (; j < text.length && depth; j++) {
      if (text[j] === "{") depth++;
      else if (text[j] === "}") depth--;
    }
    i = re.lastIndex = j;
  }
  return out + text.slice(i);
}

test("the light theme hides the star background, on the element the theme is set on", () => {
  assert.equal(rules(':root[data-theme="light"] .space-bg').length, 1);
  // The theme is an attribute of <html> (:root), set before the page draws
  // and by the toggle.
  assert.match(html, /document\.documentElement\.setAttribute\("data-theme", saved\)/);
  assert.match(html, /html\.setAttribute\("data-theme", next\)/);
});

test("the dark theme keeps it", () => {
  assert.equal(rules('data-theme="dark"').length, 0);
  // Outside rules for a screen size, the light theme's is the only one.
  const hides = withoutMedia(css).split(/\n/).filter((l) => /\.space-bg\s*\{[^}]*display:\s*none/.test(l));
  assert.deepEqual(hides.map((l) => l.trim()), [':root[data-theme="light"] .space-bg { display: none; }'], "not hidden for every theme");
  const layer = html.slice(html.indexOf('<div class="space-bg"'), html.indexOf("</div>", html.indexOf('<div class="space-bg"')));
  assert.equal((layer.match(/class="star"/g) || []).length, 42);
  assert.match(layer, /M25_63\.webp/);
  assert.match(layer, /M25_15\.webp/);
});
