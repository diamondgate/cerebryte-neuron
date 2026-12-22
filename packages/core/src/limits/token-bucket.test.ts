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

/** A bucket on a manual clock, with the Map its keys are held in. */
function bucket(options: Partial<TokenBucketOptions> = {}) {
  const time = manualClock();
  const maps: Map<unknown, unknown>[] = [];
  class Watched<K, V> extends Map<K, V> {
    constructor(entries?: readonly (readonly [K, V])[] | null) {
      super(entries);
      maps.push(this);
    }
  }
  vi.stubGlobal('Map', Watched);
  try {
    const limiter = tokenBucket({
      capacity: 3,
      refillPerSecond: 1,
      maxKeys: 8,
      clock: time.clock,
      ...options,
    });
    return { limiter, time, held: () => maps.reduce((sum, map) => sum + map.size, 0) };
  } finally {
    vi.unstubAllGlobals();
  }
}

/** The outcome of `count` takes of `key`. */
async function takes(limiter: { take(key: string): Promise<boolean> }, key: string, count: number) {
  const outcomes: boolean[] = [];
  for (let i = 0; i < count; i++) outcomes.push(await limiter.take(key));
  return outcomes;
}

afterEach(() => {
  vi.restoreAllMocks();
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
    const { limiter, held } = bucket({ maxKeys: 1_000 });
    for (let i = 0; i < 100_000; i++) await limiter.take(`key-${i}`);
    expect(held()).toBe(1_000);
  });

  it('holds at most its starting maximum under a flood of distinct keys', async () => {
    const { limiter, held, time } = bucket({ maxKeys: STARTING_MAXIMUM_KEYS });
    for (let i = 0; i < 100_000; i++) {
      time.advance(1);
      await limiter.take(`2001:db8:${i.toString(16)}::/64`);
    }
    expect(held()).toBe(STARTING_MAXIMUM_KEYS);
  });

  it('forgets the least recently seen key first, which starts again full', async () => {
    const { limiter } = bucket({ capacity: 1, maxKeys: 3 });
    for (const key of ['a', 'b', 'c']) await limiter.take(key);
    await limiter.take('d');
    expect(await limiter.take('a')).toBe(true);
    expect(await limiter.take('c')).toBe(false);
    expect(await limiter.take('d')).toBe(false);
  });

  it('keeps a limited key limited while it keeps trying, whatever else arrives', async () => {
    const { limiter, time } = bucket({ capacity: 1, refillPerSecond: 1 / 60, maxKeys: 4 });
    await limiter.take('attacker');
    for (let round = 0; round < 1_000; round++) {
      time.advance(10);
      // Fewer new keys than maxKeys between two of its tries: it is never the least recently seen.
      for (let i = 0; i < 3; i++) await limiter.take(`other-${round}-${i}`);
      expect(await limiter.take('attacker')).toBe(false);
    }
  });

  it('forgets a limited key only once maxKeys others arrive after its last try', async () => {
    const { limiter } = bucket({ capacity: 1, refillPerSecond: 1 / 60, maxKeys: 4 });
    await limiter.take('attacker');
    for (let i = 0; i < 3; i++) await limiter.take(`other-${i}`);
    expect(await limiter.take('attacker')).toBe(false);
    for (let i = 3; i < 7; i++) await limiter.take(`other-${i}`);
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
    ['fractional maxKeys', { maxKeys: 2.5 }],
    ['maxKeys over 2^24', { maxKeys: 2 ** 24 + 1 }],
    ['infinite maxKeys', { maxKeys: Infinity }],
    ['a clock that is not a function', { clock: 5 as unknown as () => number }],
  ])('refuses %s when it is made', (_, options) => {
    expect(() =>
      tokenBucket({ capacity: 3, refillPerSecond: 1, maxKeys: 8, clock: () => 0, ...options }),
    ).toThrow();
  });

  it('takes the bounds themselves', () => {
    for (const options of [
      { capacity: 1, refillPerSecond: 1 / 86_400, maxKeys: 1 },
      { capacity: 2 ** 24, refillPerSecond: 1e6, maxKeys: 2 ** 24 },
    ]) {
      expect(() => tokenBucket({ ...options, clock: () => 0 })).not.toThrow();
    }
  });
});
