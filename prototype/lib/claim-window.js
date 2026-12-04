/**
 * When a wallet can claim a claimable balance, from its claimant predicate.
 *
 * A predicate is true for a set of ledger close times. `abs_before: t` is
 * every time before t, and `not`, `and` and `or` are the complement,
 * intersection and union. (The network turns a relative predicate into an
 * absolute one when the balance is created, so Horizon serves only these.)
 * The set is kept as sorted, disjoint [start, end) intervals in Unix
 * seconds, with ±Infinity for no bound.
 *
 * AQUA locked for ICE, for one, is a balance whose owner can claim it only
 * "not before" a date years ahead.
 */

function intervals(p) {
  if (!p || typeof p !== "object") return null;
  if (p.unconditional === true) return [[-Infinity, Infinity]];
  if (p.abs_before !== undefined || p.abs_before_epoch !== undefined) {
    const t = p.abs_before_epoch !== undefined ? Number(p.abs_before_epoch) : Date.parse(p.abs_before) / 1000;
    return Number.isFinite(t) ? [[-Infinity, t]] : null;
  }
  if (p.not !== undefined) {
    const a = intervals(p.not);
    return a && complement(a);
  }
  if (Array.isArray(p.and) && p.and.length === 2) {
    const [a, b] = p.and.map(intervals);
    return a && b && intersect(a, b);
  }
  if (Array.isArray(p.or) && p.or.length === 2) {
    const [a, b] = p.or.map(intervals);
    return a && b && union(a, b);
  }
  return null;
}

function complement(set) {
  const out = [];
  let start = -Infinity;
  for (const [s, e] of set) {
    if (s > start) out.push([start, s]);
    start = e;
  }
  if (start < Infinity) out.push([start, Infinity]);
  return out;
}

function intersect(a, b) {
  const out = [];
  for (const [s1, e1] of a) {
    for (const [s2, e2] of b) {
      const s = Math.max(s1, s2);
      const e = Math.min(e1, e2);
      if (s < e) out.push([s, e]);
    }
  }
  return out; // in order: each set is sorted and disjoint
}

function union(a, b) {
  const out = [];
  for (const [s, e] of [...a, ...b].sort((x, y) => x[0] - y[0])) {
    const last = out[out.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

/**
 * { status, from, until } for a predicate at `now` (Unix seconds):
 *   now      claimable now; until: when that ends (null: no end)
 *   later    claimable from `from` (until `until`, or no end)
 *   expired  it was claimable, until `until`
 *   never    no time at all
 *   unknown  a predicate it can't read
 */
function claimWindow(predicate, now = Date.now() / 1000) {
  const iso = (t) => (Number.isFinite(t) ? new Date(t * 1000).toISOString() : null);
  const set = intervals(predicate);
  if (!set) return { status: "unknown", from: null, until: null };
  if (!set.length) return { status: "never", from: null, until: null };
  const current = set.find(([s, e]) => s <= now && now < e);
  if (current) return { status: "now", from: null, until: iso(current[1]) };
  const next = set.find(([s]) => s > now);
  if (next) return { status: "later", from: iso(next[0]), until: iso(next[1]) };
  return { status: "expired", from: null, until: iso(set[set.length - 1][1]) };
}

module.exports = { claimWindow, intervals };
