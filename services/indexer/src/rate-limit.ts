/**
 * Small in-memory token bucket, keyed (per IP for the session endpoints).
 * Each key holds up to `burst` tokens and regains `perSecond` per second.
 * In memory on purpose: a restart only resets the buckets.
 *
 * The key map is bounded: past `maxKeys`, full (idle) buckets are dropped
 * first, then the oldest, so a key-spraying flood cannot grow memory.
 */
export interface TokenBucketOptions {
  burst: number;
  perSecond: number;
  now: () => number; // seconds
  maxKeys?: number;
}

export function tokenBucket(opts: TokenBucketOptions): (key: string) => { ok: true } | { ok: false; retryAfter: number } {
  const { burst, perSecond, now } = opts;
  const maxKeys = opts.maxKeys ?? 100_000;
  const buckets = new Map<string, { tokens: number; at: number }>();
  const level = (b: { tokens: number; at: number }, t: number) =>
    Math.min(burst, b.tokens + Math.max(0, t - b.at) * perSecond);

  return (key: string) => {
    const t = now();
    let b = buckets.get(key);
    if (!b) {
      if (buckets.size >= maxKeys) {
        for (const [k, v] of buckets) if (level(v, t) >= burst) buckets.delete(k);
        for (const k of buckets.keys()) {
          if (buckets.size < maxKeys) break;
          buckets.delete(k);
        }
      }
      b = { tokens: burst, at: t };
      buckets.set(key, b);
    }
    b.tokens = level(b, t);
    b.at = t;
    if (b.tokens < 1) return { ok: false, retryAfter: Math.max(1, Math.ceil((1 - b.tokens) / perSecond)) };
    b.tokens -= 1;
    return { ok: true };
  };
}
