// Small in-memory limiter for the student surface. Nothing is persisted: a restart clears every counter.

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/**
 * Who is asking. Forwarding headers are believed only when the socket itself is the lecturer's own machine
 * (a tunnel running there); from any other socket they could be forged, so the socket address wins.
 */
export function clientKey(req) {
  const socket = String(req.socket?.remoteAddress || "unknown");
  if (!LOOPBACK.has(socket)) return socket;
  const h = req.headers || {};
  const fwd = String(h["cf-connecting-ip"] || h["true-client-ip"] || String(h["x-forwarded-for"] || "").split(",")[0] || h["x-real-ip"] || "").trim();
  return fwd.slice(0, 64) || socket;
}

export function createLimiter({ now = () => Date.now(), maxKeys = 20000 } = {}) {
  const buckets = new Map();
  function sweep(t) {
    if (buckets.size < maxKeys) return;
    for (const [k, b] of buckets) if (b.until <= t) buckets.delete(k);
    if (buckets.size >= maxKeys) buckets.clear(); // under a flood, forget rather than grow without bound
  }
  return {
    /** Counts one event; true while the key is within `max` events per `windowMs`. */
    hit(key, max, windowMs) {
      const t = now();
      let b = buckets.get(key);
      if (!b || b.until <= t) { sweep(t); b = { n: 0, until: t + windowMs }; buckets.set(key, b); }
      b.n += 1;
      return b.n <= max;
    },
    /** True when the key already used up `max` events in its current window (does not count). */
    over(key, max) {
      const b = buckets.get(key);
      return Boolean(b && b.until > now() && b.n >= max);
    },
    count(key) { const b = buckets.get(key); return b && b.until > now() ? b.n : 0; },
  };
}
