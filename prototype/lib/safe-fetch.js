/**
 * Fetching an address someone else chose, from the server.
 *
 * Two features fetch URLs that anyone can set:
 *   - the NFTs tab reads https://<issuer's home_domain>/.well-known/stellar.toml,
 *     and an issuer can set any home_domain ("localhost", "10.0.0.5", a name
 *     that resolves to either);
 *   - the collectibles tab reads each NFT's token_uri.
 * Fetched as they were, with redirects followed, those requests could reach
 * the server's own network: localhost, private addresses, the host's internal
 * services. publicFetch() only reaches the public internet:
 *   - https, on the default port, at every hop;
 *   - every address the host resolves to must be public. The check is in the
 *     connection's own DNS lookup, so a name can't pass the check with one
 *     address and connect to another;
 *   - redirects are followed by hand (at most 3), each one checked again;
 *   - one deadline for the whole fetch, and a cap on the body's size.
 * It returns a standard Response, so callers keep using res.ok, res.json().
 */

const dns = require("node:dns");
const net = require("node:net");
const http = require("node:http");
const https = require("node:https");

// Addresses that aren't the public internet (IANA special-purpose registries).
// The IPv4 ranges also match the same addresses written IPv4-mapped
// (::ffff:a.b.c.d), so ::ffff:0:0/96 isn't listed: BlockList would match
// every IPv4 address against it.
const NOT_PUBLIC = new net.BlockList();
for (const [a, p] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
]) NOT_PUBLIC.addSubnet(a, p, "ipv4");
for (const [a, p] of [
  ["::", 127],          // :: and ::1
  ["64:ff9b::", 96],    // NAT64, which can carry a private IPv4 address
  ["64:ff9b:1::", 48],
  ["100::", 64],        // discard
  ["2001::", 23],       // IETF protocol assignments, Teredo included
  ["2001:db8::", 32],   // documentation
  ["2002::", 16],       // 6to4, which can carry a private IPv4 address
  ["fc00::", 7],        // unique local (Railway's private network is fd12::/16)
  ["fe80::", 10],       // link-local
  ["ff00::", 8],        // multicast
]) NOT_PUBLIC.addSubnet(a, p, "ipv6");

function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 0) return false;
  return !NOT_PUBLIC.check(address, family === 4 ? "ipv4" : "ipv6");
}

class RefusedError extends Error {
  constructor(message) { super(message); this.code = "ENOTPUBLIC"; }
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const NO_BODY = new Set([204, 205, 304]);

/**
 * Builds a fetch with the rules above. The options are for tests: `resolve`
 * replaces dns.lookup, `isPublic` the address check, `allowHttp` lets a test
 * serve plain http from a local server. publicFetch below uses none of them.
 */
function createPublicFetch({ resolve, isPublic = isPublicAddress, allowHttp = false } = {}) {
  const lookupAll = resolve || ((host, cb) => dns.lookup(host, { all: true, verbatim: true }, cb));

  // The connection's own lookup: it connects only to addresses it checked.
  function lookup(hostname, options, cb) {
    lookupAll(hostname, (err, addrs) => {
      if (err) return cb(err);
      if (!addrs || addrs.length === 0) return cb(new RefusedError(`${hostname} has no address`));
      const bad = addrs.find((a) => !isPublic(a.address));
      if (bad) return cb(new RefusedError(`${hostname} resolves to ${bad.address}, not a public address`));
      if (options && options.all) return cb(null, addrs);
      cb(null, addrs[0].address, addrs[0].family);
    });
  }

  function checkUrl(raw) {
    let u;
    try { u = new URL(raw); } catch { throw new RefusedError("not a URL"); }
    const okProtocol = u.protocol === "https:" || (allowHttp && u.protocol === "http:");
    if (!okProtocol) throw new RefusedError(`${u.protocol} isn't allowed, only https:`);
    if (u.username || u.password) throw new RefusedError("credentials in the URL aren't allowed");
    if (u.port !== "" && !allowHttp) throw new RefusedError(`port ${u.port} isn't allowed`);
    const host = u.hostname.replace(/^\[|\]$/g, "");
    // An IP written in the URL skips DNS, so it's checked here.
    if (net.isIP(host) && !isPublic(host)) throw new RefusedError(`${host} isn't a public address`);
    return u;
  }

  function once(u, { deadline, maxBytes, headers }) {
    return new Promise((resolveP, reject) => {
      const mod = u.protocol === "http:" ? http : https;
      const left = deadline - Date.now();
      if (left <= 0) return reject(new Error("timed out"));
      const req = mod.request(u, { method: "GET", headers, lookup, agent: false }, (res) => {
        const status = res.statusCode;
        if (REDIRECTS.has(status)) {
          res.resume();
          return resolveP({ status, location: res.headers.location || null });
        }
        const declared = Number(res.headers["content-length"]);
        if (Number.isFinite(declared) && declared > maxBytes) {
          req.destroy();
          return reject(new Error(`body over ${maxBytes} bytes`));
        }
        const chunks = [];
        let size = 0;
        res.on("data", (c) => {
          size += c.length;
          if (size > maxBytes) { req.destroy(new Error(`body over ${maxBytes} bytes`)); return; }
          chunks.push(c);
        });
        res.on("end", () => {
          const h = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (v != null) h.set(k, Array.isArray(v) ? v.join(", ") : String(v));
          }
          resolveP({ status, headers: h, body: Buffer.concat(chunks) });
        });
        res.on("error", reject);
      });
      const timer = setTimeout(() => req.destroy(new Error("timed out")), left);
      req.on("close", () => clearTimeout(timer));
      req.on("error", reject);
      req.end();
    });
  }

  return async function publicFetch(url, { timeoutMs = 5000, maxBytes = 256 * 1024, maxRedirects = 3, headers = {} } = {}) {
    const deadline = Date.now() + timeoutMs;
    let u = checkUrl(url);
    for (let hop = 0; ; hop++) {
      const r = await once(u, { deadline, maxBytes, headers: { "user-agent": "stellarscope", ...headers } });
      if (r.location === undefined) {
        const status = r.status >= 200 && r.status <= 599 ? r.status : 502;
        return new Response(NO_BODY.has(status) ? null : r.body, { status, headers: r.headers });
      }
      if (!r.location) throw new Error(`HTTP ${r.status} without a Location`);
      if (hop >= maxRedirects) throw new Error(`more than ${maxRedirects} redirects`);
      u = checkUrl(new URL(r.location, u).toString());
    }
  };
}

const publicFetch = createPublicFetch();

module.exports = { publicFetch, createPublicFetch, isPublicAddress, RefusedError };
