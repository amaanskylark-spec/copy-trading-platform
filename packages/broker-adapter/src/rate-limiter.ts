/**
 * Simple per-key token bucket used to stay under broker order-rate caps.
 * In-memory by design: it is a throttle, not a source of truth.
 */
export class TokenBucket {
  private tokens: number;
  private last: number;
  constructor(private readonly ratePerSec: number, private readonly burst = ratePerSec) {
    this.tokens = burst;
    this.last = Date.now();
  }

  private refill() {
    const now = Date.now();
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) / 1000) * this.ratePerSec);
    this.last = now;
  }

  /** Wait until a token is available (max `maxWaitMs`). Returns false if it would wait longer. */
  async take(maxWaitMs = 5000): Promise<boolean> {
    const deadline = Date.now() + maxWaitMs;
    for (;;) {
      this.refill();
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return true;
      }
      const waitMs = Math.ceil(((1 - this.tokens) / this.ratePerSec) * 1000);
      if (Date.now() + waitMs > deadline) return false;
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}

export class KeyedRateLimiter {
  private buckets = new Map<string, TokenBucket>();
  constructor(private readonly ratePerSec: number) {}
  take(key: string, maxWaitMs?: number): Promise<boolean> {
    let b = this.buckets.get(key);
    if (!b) {
      b = new TokenBucket(this.ratePerSec);
      this.buckets.set(key, b);
    }
    return b.take(maxWaitMs);
  }
}
