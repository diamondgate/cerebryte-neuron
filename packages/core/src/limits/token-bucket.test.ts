import { afterEach, describe, expect, it, vi } from 'vitest';
import { STARTING_MAXIMUM_KEYS, STARTING_RATE_LIMITS } from './limiter.js';
import { tokenBucket, type TokenBucketOptions } from './token-bucket.js';

/** A clock the test moves, in milliseconds. */
function manualClock(start = 0) {
  let now = start;
  return {
    clock: () => now,
    set: (to: number) => void (now = to),
    advance: (by: number) => void (now += by),
  };
}

/** A bucket on a manual clock. */
function bucket(options: Partial<TokenBucketOptions> = {}) {
  const time = manualClock();
  const limiter = tokenBucket({
    capacity: 3,
    refillPerSecond: 1,
    maxKeys: 8,
    clock: time.clock,
    ...options,
  });
  return { limiter, time };
}

/**
 * A bucket whose Maps are watched until the test ends, and how many keys it holds: its two newest
 * Maps are its generations, the older made first. Only its takes may run while it is counted, so
 * that every Map made is one of its own.
 */
function watched(options: Partial<TokenBucketOptions> = {}) {
  const maps: Map<unknown, unknown>[] = [];
  class Watched<K, V> extends Map<K, V> {
    constructor(entries?: readonly (readonly [K, V])[] | null) {
      super(entries);
      maps.push(this);
    }
  }
  vi.stubGlobal('Map', Watched);
  const held = () => maps.slice(-2).reduce((sum, map) => sum + map.size, 0);
  return { ...bucket(options), held };
}

/** The outcome of `count` takes of `key`. */
async function takes(limiter: { take(key: string): Promise<boolean> }, key: string, count: number) {
  const outcomes: boolean[] = [];
  for (let i = 0; i < count; i++) outcomes.push(await limiter.take(key));
  return outcomes;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('tokenBucket', () => {
  it('lets a key make capacity requests at once, then refuses it', async () => {
    const { limiter } = bucket();
    expect(await takes(limiter, 'a', 5)).toStrictEqual([true, true, true, false, false]);
  });

  it('keeps each key its own allowance', async () => {
    const { limiter } = bucket();
    await takes(limiter, 'a', 3);
    expect(await takes(limiter, 'b', 4)).toStrictEqual([true, true, true, false]);
    expect(await limiter.take('a')).toBe(false);
  });

  it('gives a token back each 1/refillPerSecond, never more than capacity', async () => {
    const { limiter, time } = bucket({ capacity: 3, refillPerSecond: 2 });
    await takes(limiter, 'a', 3);
    time.advance(499);
    expect(await limiter.take('a')).toBe(false);
    time.advance(1);
    expect(await takes(limiter, 'a', 2)).toStrictEqual([true, false]);
    time.advance(3_600_000);
    expect(await takes(limiter, 'a', 4)).toStrictEqual([true, true, true, false]);
  });

  it('spends nothing on a refused take', async () => {
    const { limiter, time } = bucket({ capacity: 1, refillPerSecond: 1 });
    await limiter.take('a');
    for (let i = 0; i < 9; i++) {
      time.advance(100);
      expect(await limiter.take('a')).toBe(false);
    }
    time.advance(100);
    expect(await limiter.take('a')).toBe(true);
  });

  it('takes a clock going back as no time passing', async () => {
    const { limiter, time } = bucket({ capacity: 2, refillPerSecond: 1 });
    time.set(10_000);
    await takes(limiter, 'a', 2);
    time.set(0);
    expect(await limiter.take('a')).toBe(false);
    time.set(10_999);
    expect(await limiter.take('a')).toBe(false);
    time.set(11_000);
    expect(await takes(limiter, 'a', 2)).toStrictEqual([true, false]);
  });

  it('gives a key seen while the clock was back no extra tokens once it comes forward', async () => {
    const { limiter, time } = bucket({ capacity: 2, refillPerSecond: 1 });
    time.set(10_000);
    await limiter.take('a');
    time.set(0);
    expect(await takes(limiter, 'b', 3)).toStrictEqual([true, true, false]);
    time.set(10_000);
    expect(await limiter.take('b')).toBe(false);
  });

  it('allows nothing extra on a clock that goes back and forth', async () => {
    const { limiter, time } = bucket({ capacity: 1, refillPerSecond: 1 });
    time.set(5_000);
    expect(await limiter.take('a')).toBe(true);
    let allowed = 0;
    for (let i = 0; i < 1_000; i++) {
      time.set(i % 2 === 0 ? 0 : 5_500);
      if (await limiter.take('a')) allowed++;
    }
    expect(allowed).toBe(0);
    time.set(6_000);
    expect(await limiter.take('a')).toBe(true);
  });

  it('fails a take, rather than guess, when the clock gives no time', async () => {
    for (const reading of [NaN, Infinity, -Infinity]) {
      const { limiter } = bucket({ clock: () => reading });
      await expect(limiter.take('a')).rejects.toThrow(RangeError);
    }
  });

  it('lets through exactly the allowance over a long flood, without drift', async () => {
    for (const { limit, periodSeconds } of Object.values(STARTING_RATE_LIMITS)) {
      const { limiter, time } = bucket({ capacity: limit, refillPerSecond: limit / periodSeconds });
      let allowed = 0;
      // A take every 10 ms for an hour.
      for (let t = 0; t <= 3_600_000; t += 10) {
        time.set(t);
        if (await limiter.take('a')) allowed++;
      }
      expect(allowed).toBe(limit + (3_600 * limit) / periodSeconds);
    }
  });

  it('lets through exactly the allowance at a rate a float cannot hold', async () => {
    // One token each 29.999999999999996 ms, taken every 7 ms for an hour, ending mid-interval.
    const { limiter, time } = bucket({ capacity: 7, refillPerSecond: 100 / 3 });
    let allowed = 0;
    for (let t = 0; t <= 3_600_015; t += 7) {
      time.set(t);
      if (await limiter.take('a')) allowed++;
    }
    expect(allowed).toBe(7 + 120_000);
  });

  it('holds at most maxKeys keys, however many it sees', async () => {
    const { limiter, held } = watched({ maxKeys: 1_000 });
    let most = 0;
    for (let i = 0; i < 100_000; i++) {
      await limiter.take(`key-${i}`);
      most = Math.max(most, held());
    }
    vi.unstubAllGlobals();
    expect(most).toBe(1_000);
  });

  it('holds at most its starting maximum under a flood of distinct keys', async () => {
    const { limiter, held, time } = watched({ maxKeys: STARTING_MAXIMUM_KEYS });
    let most = 0;
    for (let i = 0; i < 100_000; i++) {
      time.advance(1);
      await limiter.take(`2001:db8:${i.toString(16)}::/64`);
      most = Math.max(most, held());
    }
    vi.unstubAllGlobals();
    expect(most).toBe(STARTING_MAXIMUM_KEYS);
  });

  it('takes no longer per new key at its starting maximum than with a few keys', async () => {
    /** The fastest of five runs of takes of new keys, once maxKeys is reached, per take. */
    const perTake = async (maxKeys: number) => {
      const limiter = tokenBucket({ capacity: 3, refillPerSecond: 1, maxKeys, clock: () => 0 });
      let i = 0;
      for (; i < 2 * maxKeys; i++) await limiter.take(`key-${i}`);
      let fastest = Infinity;
      for (let run = 0; run < 5; run++) {
        const started = performance.now();
        for (let j = 0; j < 20_000; j++, i++) await limiter.take(`key-${i}`);
        fastest = Math.min(fastest, (performance.now() - started) / 20_000);
      }
      return fastest;
    };
    const few = await perTake(64);
    // Searching for a key to forget made this some 30 times slower; a flat cost is about 1.2, and
    // up to 3 on a busy machine. The bound leaves room for a shared CI runner.
    expect(await perTake(STARTING_MAXIMUM_KEYS)).toBeLessThan(10 * few);
  });

  it('forgets a key once maxKeys others arrive after it, and it starts again full', async () => {
    const { limiter } = bucket({ capacity: 1, maxKeys: 8 });
    await limiter.take('a');
    for (let i = 0; i < 8; i++) await limiter.take(`other-${i}`);
    expect(await limiter.take('a')).toBe(true);
  });

  it('keeps a limited key limited while maxKeys/2 others arrive between its tries', async () => {
    const { limiter, time } = bucket({ capacity: 1, refillPerSecond: 1 / 60, maxKeys: 8 });
    await limiter.take('attacker');
    for (let round = 0; round < 1_000; round++) {
      time.advance(10);
      for (let i = 0; i < 4; i++) await limiter.take(`other-${round}-${i}`);
      expect(await limiter.take('attacker')).toBe(false);
    }
  });

  it('keeps each key a refused take refreshes, wherever it falls in a generation', async () => {
    for (let offset = 0; offset < 8; offset++) {
      const { limiter } = bucket({ capacity: 1, refillPerSecond: 1 / 60, maxKeys: 8 });
      for (let i = 0; i < offset; i++) await limiter.take(`before-${i}`);
      await limiter.take('attacker');
      for (let i = 0; i < 4; i++) await limiter.take(`after-${i}`);
      expect(await limiter.take('attacker')).toBe(false);
    }
  });

  it('moves a key seen again from the older generation into the newer', async () => {
    const { limiter } = bucket({ capacity: 1, refillPerSecond: 1 / 60, maxKeys: 8 });
    await limiter.take('attacker');
    for (let i = 0; i < 4; i++) await limiter.take(`first-${i}`);
    // Now in the older generation; a try moves it, so the next rotation keeps it.
    expect(await limiter.take('attacker')).toBe(false);
    for (let i = 0; i < 4; i++) await limiter.take(`second-${i}`);
    expect(await limiter.take('attacker')).toBe(false);
    for (let i = 0; i < 8; i++) await limiter.take(`third-${i}`);
    expect(await limiter.take('attacker')).toBe(true);
  });

  it.each([
    ['a capacity of 0', { capacity: 0 }],
    ['a fractional capacity', { capacity: 1.5 }],
    ['a negative capacity', { capacity: -1 }],
    ['a capacity over 2^24', { capacity: 2 ** 24 + 1 }],
    ['a capacity that is not a number', { capacity: NaN }],
    ['an infinite capacity', { capacity: Infinity }],
    ['a refill of 0', { refillPerSecond: 0 }],
    ['a negative refill', { refillPerSecond: -1 }],
    ['a refill of less than one a day', { refillPerSecond: 1 / 86_401 }],
    ['a refill over 10^6', { refillPerSecond: 1e6 + 1 }],
    ['a refill that is not a number', { refillPerSecond: NaN }],
    ['an infinite refill', { refillPerSecond: Infinity }],
    ['maxKeys of 0', { maxKeys: 0 }],
    ['maxKeys of 1, too few for two generations', { maxKeys: 1 }],
    ['fractional maxKeys', { maxKeys: 2.5 }],
    ['maxKeys over 2^20', { maxKeys: 2 ** 20 + 1 }],
    ['infinite maxKeys', { maxKeys: Infinity }],
    ['a clock that is not a function', { clock: 5 as unknown as () => number }],
  ])('refuses %s when it is made', (_, options) => {
    expect(() =>
      tokenBucket({ capacity: 3, refillPerSecond: 1, maxKeys: 8, clock: () => 0, ...options }),
    ).toThrow();
  });

  it('takes the bounds themselves', () => {
    for (const options of [
      { capacity: 1, refillPerSecond: 1 / 86_400, maxKeys: 2 },
      { capacity: 2 ** 24, refillPerSecond: 1e6, maxKeys: 2 ** 20 },
    ]) {
      expect(() => tokenBucket({ ...options, clock: () => 0 })).not.toThrow();
    }
  });
});
