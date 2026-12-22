// An in-memory limit, for the generic binary and for tests: a token bucket per key, in bounded
// memory. Each key holds one number, the time its bucket is full again (the generic cell rate
// algorithm), so a take recomputes the key's tokens from the clock rather than adding up refills,
// and rounding cannot build up.
//
// Memory is bounded by maxKeys. A new key past it forgets the least recently seen one, which then
// starts again full: forgetting a full bucket loses nothing, and every take, a refused one
// included, makes its key the most recently seen. So a caller that keeps trying stays limited
// unless maxKeys other keys arrive between two of its tries, and under such a flood only the
// oldest keys are forgotten.
import type { RateLimiter } from './limiter.js';

/** The most keys a Map holds safely, and so the most a bucket's count may be. */
const MAXIMUM_KEYS = 1 << 24;

export interface TokenBucketOptions {
  /** How many requests a key may make at once: the bucket's size, an integer from 1 to 2^24. */
  readonly capacity: number;
  /** How fast a key's bucket refills, in requests a second: from one a day to 10^6. */
  readonly refillPerSecond: number;
  /** The most keys held at once, an integer from 1 to 2^24. */
  readonly maxKeys: number;
  /** A clock that never goes back, in milliseconds; a step back is taken as no time passing. */
  readonly clock: () => number;
}

/** A limiter of `capacity` requests at once per key, refilled at `refillPerSecond`. */
export function tokenBucket(options: TokenBucketOptions): RateLimiter {
  const { capacity, refillPerSecond, maxKeys, clock } = options;
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > MAXIMUM_KEYS) {
    throw new RangeError('tokenBucket: capacity is not an integer from 1 to 2^24');
  }
  if (!Number.isFinite(refillPerSecond) || refillPerSecond < 1 / 86_400 || refillPerSecond > 1e6) {
    throw new RangeError('tokenBucket: refillPerSecond is not from one a day to 10^6');
  }
  if (!Number.isSafeInteger(maxKeys) || maxKeys < 1 || maxKeys > MAXIMUM_KEYS) {
    throw new RangeError('tokenBucket: maxKeys is not an integer from 1 to 2^24');
  }
  if (typeof clock !== 'function') throw new TypeError('tokenBucket: clock is not a function');

  /** The milliseconds one token takes to come back. */
  const interval = 1000 / refillPerSecond;
  /** How far ahead of now a bucket's full time may be for it to hold a token still. */
  const tolerance = (capacity - 1) * interval;
  /** Each key's time its bucket is full again, least recently seen first. */
  const fullAt = new Map<string, number>();
  let latest = -Infinity;

  return {
    take: async (key) => {
      const reading = clock();
      if (!Number.isFinite(reading)) throw new RangeError('tokenBucket: the clock gave no time');
      latest = Math.max(latest, reading);
      const now = latest;
      const previous = fullAt.get(key);
      const from = previous === undefined || previous < now ? now : previous;
      const allowed = from - now <= tolerance;
      if (previous !== undefined) {
        fullAt.delete(key);
      } else if (fullAt.size >= maxKeys) {
        const oldest = fullAt.keys().next();
        if (!oldest.done) fullAt.delete(oldest.value);
      }
      fullAt.set(key, allowed ? from + interval : from);
      return allowed;
    },
  };
}
