/** A fixed window per key, in memory: one instance serves one user, so nothing more is needed. */
export function createRateLimit(now: () => number = Date.now) {
  const windows = new Map<string, { count: number; resetAt: number }>();
  const maxKeys = 10_000;

  /** Counts a hit; false once `limit` hits fell into the current window of `windowMs`. */
  return function allow(
    key: string,
    limit: number,
    windowMs = 60_000,
  ): boolean {
    const time = now();
    if (windows.size >= maxKeys) {
      for (const [k, w] of windows) if (w.resetAt <= time) windows.delete(k);
    }
    let window = windows.get(key);
    if (!window || window.resetAt <= time) {
      window = { count: 0, resetAt: time + windowMs };
      windows.set(key, window);
    }
    window.count++;
    return window.count <= limit;
  };
}
