// /.well-known/security.txt (RFC 9116): where to report a security issue.
//
// The site's Security page says how to report one, but scanners and
// researchers look for this file first, and the site answered 404.

const { request } = require("./helpers");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { app } = require("../server.js");
const FILE = fs.readFileSync(path.join(__dirname, "../security.txt"), "utf8");

/** RFC 9116 fields: [name (lower case), value], comments and blank lines skipped. */
function fields(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (line === "" || line.startsWith("#")) continue;
    const m = /^([A-Za-z0-9-]+): (.+)$/.exec(line);
    assert.ok(m, `not a comment, a blank line or "Field: value": ${JSON.stringify(line)}`);
    out.push([m[1].toLowerCase(), m[2]]);
  }
  return out;
}

test("served at /.well-known/security.txt and /security.txt, as UTF-8 plain text", async () => {
  for (const url of ["/.well-known/security.txt", "/security.txt"]) {
    const res = await request(app, "GET", url);
    assert.equal(res.status, 200, url);
    assert.equal(res.headers["content-type"], "text/plain; charset=utf-8", url);
    assert.equal(res.headers["x-content-type-options"], "nosniff", url);
    assert.equal(res.raw, FILE, url);
  }
});

test("its fields are what RFC 9116 asks for", () => {
  const f = fields(FILE);
  const all = (name) => f.filter(([n]) => n === name).map(([, v]) => v);

  const contacts = all("contact");
  assert.ok(contacts.length >= 1, "at least one Contact");
  for (const c of contacts) assert.match(c, /^(https:\/\/|mailto:|tel:)/, c);
  assert.ok(contacts.includes("https://github.com/kebkoether/moonshot_bank/security/advisories/new"));

  assert.deepEqual(all("canonical"), ["https://stellarscope.xyz/.well-known/security.txt"]);
  assert.deepEqual(all("preferred-languages"), ["en"]);

  // The Policy link lands on the Security page's reporting section.
  const [policy] = all("policy");
  assert.equal(policy, "https://stellarscope.xyz/security.html#reporting");
  const page = fs.readFileSync(path.join(__dirname, "../public/security.html"), "utf8");
  assert.match(page, /<h2 id="reporting">8\. Reporting a Vulnerability<\/h2>/);
  assert.match(page, /github\.com\/kebkoether\/moonshot_bank\/security\/advisories/);
});

test("Expires: one, a full date and time, less than a year ahead, and not passed (renew it before then)", () => {
  const expires = fields(FILE).filter(([n]) => n === "expires").map(([, v]) => v);
  assert.equal(expires.length, 1);
  assert.match(expires[0], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
  const at = Date.parse(expires[0]);
  assert.ok(at > Date.now(),
    `security.txt expired on ${expires[0]}: set Expires to a date less than a year ahead (RFC 9116 §2.5.5)`);
  assert.ok(at - Date.now() < 366 * 24 * 60 * 60 * 1000, "RFC 9116 recommends less than a year ahead");
});
