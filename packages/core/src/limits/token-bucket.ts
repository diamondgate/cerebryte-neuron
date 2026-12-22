// An in-memory limit, for the generic binary and for tests: a token bucket per key, in bounded
// memory. Each key holds one number, the time its bucket is full again (the generic cell rate
// algorithm), so a take recomputes the key's tokens from the clock rather than adding up refills,
// and rounding cannot build up.
//
// Memory is bounded by maxKeys, in two generations of at most maxKeys/2 keys each: a key seen goes
// into the newer, carried over from the older when it was there. Once the newer holds maxKeys/2,
// the older is dropped whole and the newer becomes the older. A forgotten key starts again full:
// forgetting a full bucket loses nothing, and every take, a refused one included, puts its key in
// the newer generation. So a caller that keeps trying stays limited while at most maxKeys/2 other
// keys arrive between two of its tries, and is forgotten at the latest once maxKeys have; under
// such a flood only keys not seen lately are forgotten. Each take costs the same whatever maxKeys
// is: nothing is ever searched for a key to forget.
import type { RateLimiter } from './limiter.js';

/** The largest bucket, far above any limit the edge sets. */
const MAXIMUM_CAPACITY = 1 << 24;
/** The most keys held: 2^20 already take tens of megabytes, 16 times the starting maximum. */
const MAXIMUM_KEYS = 1 << 20;

export interface TokenBucketOptions {
  /** How many requests a key may make at once: the bucket's size, an integer from 1 to 2^24. */
  readonly capacity: number;
  /** How fast a key's bucket refills, in requests a second: from one a day to 10^6. */
  readonly refillPerSecond: number;
  /** The most keys held at once, an integer from 2 to 2^20. */
  readonly maxKeys: number;
  /** A clock that never goes back, in milliseconds; a step back is taken as no time passing. */
  readonly clock: () => number;
}

/** A limiter of `capacity` requests at once per key, refilled at `refillPerSecond`. */
export function tokenBucket(options: TokenBucketOptions): RateLimiter {
  const { capacity, refillPerSecond, maxKeys, clock } = options;
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > MAXIMUM_CAPACITY) {
    throw new RangeError('tokenBucket: capacity is not an integer from 1 to 2^24');
  }
  if (!Number.isFinite(refillPerSecond) || refillPerSecond < 1 / 86_400 || refillPerSecond > 1e6) {
    throw new RangeError('tokenBucket: refillPerSecond is not from one a day to 10^6');
  }
  if (!Number.isSafeInteger(maxKeys) || maxKeys < 2 || maxKeys > MAXIMUM_KEYS) {
    throw new RangeError('tokenBucket: maxKeys is not an integer from 2 to 2^20');
  }
  if (typeof clock !== 'function') throw new TypeError('tokenBucket: clock is not a function');

  /** The milliseconds one token takes to come back. */
  const interval = 1000 / refillPerSecond;
  /** How far ahead of now a bucket's full time may be for it to hold a token still. */
  const tolerance = (capacity - 1) * interval;
  /** The most keys one generation holds. */
  const generation = Math.floor(maxKeys / 2);
  /** Each key's time its bucket is full again: the keys seen before, and those seen lately. */
  let older = new Map<string, number>();
  let newer = new Map<string, number>();
  let latest = -Infinity;

  return {
    take: async (key) => {
      const reading = clock();
      if (!Number.isFinite(reading)) throw new RangeError('tokenBucket: the clock gave no time');
      latest = Math.max(latest, reading);
      const now = latest;
      let previous = newer.get(key);
      if (previous === undefined) {
        previous = older.get(key);
        if (newer.size >= generation) {
          older = newer;
          newer = new Map();
        }
      }
      const from = previous === undefined || previous < now ? now : previous;
      const allowed = from - now <= tolerance;
      newer.set(key, allowed ? from + interval : from);
      return allowed;
    },
  };
}
