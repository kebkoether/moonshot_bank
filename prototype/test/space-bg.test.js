// The page's star background holds still on phones.
//
// The background is a fixed layer with 42 stars and two images, all placed
// by percentage of it. It was height:100%: on a phone, the layer grows and
// shrinks as the address bar slides away and back while scrolling, so every
// star moved with it. On an iPhone 13 (the bar is 86 px), a star at 50% moved
// 39 px, one at 90% moved 77 px, and the images 26 px. Sized by the large
// viewport (100lvh, which doesn't change with the bar; 100vh before lvh, the
// same on phones), it holds still.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");

test("the background layer is as tall as the large viewport, not 100% of whatever the viewport is now", () => {
  const rule = /\.space-bg \{([^}]*)\}/.exec(html);
  assert.ok(rule, "a .space-bg rule in the stylesheet");
  const decl = rule[1];
  assert.match(decl, /position: fixed;/);
  // 100vh first (browsers without lvh), then 100lvh, which wins where known.
  assert.match(decl, /height: 100vh; height: 100lvh;/);
  assert.doesNotMatch(decl, /height: 100%|dvh|svh/, "100% and the dynamic units resize with the address bar");
  // The element itself carries no size of its own.
  assert.match(html, /<div class="space-bg">\n/);
  assert.doesNotMatch(html, /class="space-bg" style=/);
});

test("the stars and the two images are still in it, placed by percentage", () => {
  const start = html.indexOf('<div class="space-bg">');
  const layer = html.slice(start, html.indexOf("\n  </div>", start));
  assert.equal((layer.match(/<span class="star" style="--d:[\d.]+s;width:\dpx;height:\dpx;top:\d+%;left:\d+%;"><\/span>/g) || []).length, 42);
  assert.match(layer, /<img src="\/M25_63\.webp" alt="" style="position:absolute;top:30%;left:8%;/);
  assert.match(layer, /<img src="\/M25_15\.webp" alt="" style="position:absolute;top:30%;right:8%;/);
});
