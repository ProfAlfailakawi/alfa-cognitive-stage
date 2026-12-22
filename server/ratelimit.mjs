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

/** The phone itself: its random token when it sent one, otherwise its address. */
export function deviceKey(req) {
  const token = String(req.headers?.["x-voter-token"] || "");
  return /^[a-f0-9]{24,64}$/.test(token) ? token : `address:${clientKey(req)}`;
}

const MISS_WINDOW = 300_000, JOINED_WINDOW = 12 * 3600_000;
/**
 * Limits for the student pages. A whole hall can sit behind one address (campus Wi-Fi, a tunnel), so what a person may
 * do is counted per phone; the per-address ceilings are only a backstop, far above what a full hall needs.
 * Phones and addresses are counted apart: many new phones can never push an address count out of memory.
 */
export function createStudentGuard({ now, perDevice = 120, perNetwork = 20000, wrongPerDevice = 30, wrongPerNetwork = 300 } = {}) {
  const networks = createLimiter({ now }), devices = createLimiter({ now });
  return {
    /** Requests per minute. An open page asks 30 times a minute. */
    request(req) {
      return networks.hit(`req|${clientKey(req)}`, perNetwork, 60_000) && devices.hit(`req|${deviceKey(req)}`, perDevice, 60_000);
    },
    /**
     * Guessing session codes. Only different wrong codes count, so a phone left on last week's link locks nobody.
     * A phone already inside a session stays in it whatever others on its network do.
     */
    code(req, code, exists) {
      const device = deviceKey(req), address = clientKey(req), wrong = String(code).slice(0, 12);
      const joined = `in|${wrong}|${device}`;
      if (exists && devices.over(joined, 1)) return true;
      if (devices.over(`miss|${device}`, wrongPerDevice) || networks.over(`miss|${address}`, wrongPerNetwork)) return false;
      if (exists) devices.hit(joined, 1, JOINED_WINDOW);
      else {
        if (devices.hit(`wrong|${device}|${wrong}`, 1, MISS_WINDOW)) devices.hit(`miss|${device}`, wrongPerDevice, MISS_WINDOW);
        if (networks.hit(`wrong|${address}|${wrong}`, 1, MISS_WINDOW)) networks.hit(`miss|${address}`, wrongPerNetwork, MISS_WINDOW);
      }
      return true;
    },
  };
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
