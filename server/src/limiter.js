/**
 * 실패 횟수 제한(메모리). 키마다 첫 실패부터 windowMs 안에 max 번 실패하면 그 창이 끝날 때까지 막는다
 * @param {{max?: number, windowMs?: number, now?: () => number}} [opts]
 */
export function createLimiter({ max = 10, windowMs = 5 * 60 * 1000, now = Date.now } = {}) {
  const hits = new Map(); // key → {n, until}
  const live = (k) => {
    const h = hits.get(k);
    if (h && h.until <= now()) hits.delete(k);
    return hits.get(k);
  };
  return {
    /** 하나라도 한도에 닿았으면 true */
    blocked: (...keys) => keys.some((k) => (live(k)?.n ?? 0) >= max),
    /** 실패 한 번을 모든 키에 센다 */
    fail(...keys) {
      for (const k of keys) {
        const h = live(k);
        hits.set(k, { n: (h?.n ?? 0) + 1, until: h?.until ?? now() + windowMs });
      }
      if (hits.size > 1000) for (const k of [...hits.keys()]) live(k); // 묵은 키 정리
    },
  };
}
