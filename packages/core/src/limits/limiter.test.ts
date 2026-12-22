import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  allowAll,
  guardedLimits,
  noLimits,
  RATE_LIMIT_TIMEOUT_MS,
  type RateLimiter,
} from './limiter.js';

const answering = (allowed: unknown): RateLimiter => ({ take: async () => allowed as boolean });
const throwing = (thrown: unknown): RateLimiter => ({
  take: () => {
    throw thrown;
  },
});
const rejecting = (thrown: unknown): RateLimiter => ({ take: () => Promise.reject(thrown) });

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('allowAll', () => {
  it('refuses nothing', async () => {
    for (let i = 0; i < 1_000; i++) expect(await allowAll.take('192.0.2.1')).toBe(true);
    expect(Object.values(noLimits)).toStrictEqual([allowAll, allowAll, allowAll]);
  });
});

describe('guardedLimits', () => {
  it("passes on each limiter's answer for the key it is given", async () => {
    const taken: [string, string][] = [];
    const recording = (name: string, allowed: boolean): RateLimiter => ({
      take: async (key) => {
        taken.push([name, key]);
        return allowed;
      },
    });
    const guarded = guardedLimits({
      address: recording('address', true),
      addressSignIn: recording('addressSignIn', false),
      fleetSignIn: recording('fleetSignIn', true),
    });
    expect(await guarded.address('a')).toBe('allowed');
    expect(await guarded.addressSignIn('b')).toBe('refused');
    expect(await guarded.fleetSignIn('c')).toBe('allowed');
    expect(taken).toStrictEqual([
      ['address', 'a'],
      ['addressSignIn', 'b'],
      ['fleetSignIn', 'c'],
    ]);
  });

  it.each([
    ['throws', throwing(new TypeError('MARKER-7f3a')), 'TypeError'],
    ['rejects', rejecting(new RangeError('MARKER-7f3a')), 'RangeError'],
    ['throws something other than an Error', throwing('MARKER-7f3a'), 'string'],
    ['answers undefined', answering(undefined), 'undefined'],
    ['answers an object', answering({ success: true }), 'object'],
    ['answers a string', answering('MARKER-7f3a'), 'string'],
    ['answers 1', answering(1), 'number'],
  ])('answers failed for a limiter that %s, logging its name alone', async (_, limiter, name) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const guarded = guardedLimits({ ...noLimits, address: limiter });
    expect(await guarded.address('MARKER-7f3a')).toBe('failed');
    expect(log.mock.calls).toStrictEqual([['neuron_rate_limit_error', name]]);
  });

  it('answers failed for a limiter whose error cannot even be named', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const hostile = new Error('MARKER-7f3a');
    Object.defineProperty(hostile, 'name', {
      get() {
        throw new Error('MARKER-7f3a');
      },
    });
    const guarded = guardedLimits({ ...noLimits, fleetSignIn: throwing(hostile) });
    expect(await guarded.fleetSignIn('MARKER-7f3a')).toBe('failed');
    expect(log.mock.calls).toStrictEqual([['neuron_rate_limit_error', 'unknown']]);
  });

  it('logs only the first failure of any of its limiters', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const guarded = guardedLimits({
      address: throwing(new TypeError('MARKER-7f3a')),
      addressSignIn: rejecting(new Error('MARKER-7f3a')),
      fleetSignIn: answering(undefined),
    });
    for (let i = 0; i < 100; i++) {
      expect(await guarded.address('k')).toBe('failed');
      expect(await guarded.addressSignIn('k')).toBe('failed');
      expect(await guarded.fleetSignIn('k')).toBe('failed');
    }
    expect(log.mock.calls).toStrictEqual([['neuron_rate_limit_error', 'TypeError']]);
  });

  it('keeps answering once a failing limiter recovers', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let failing = true;
    const flaky: RateLimiter = {
      take: async () => {
        if (failing) throw new Error('down');
        return false;
      },
    };
    const guarded = guardedLimits({ ...noLimits, address: flaky });
    expect(await guarded.address('k')).toBe('failed');
    failing = false;
    expect(await guarded.address('k')).toBe('refused');
  });

  describe('with a limiter that does not answer', () => {
    const silent: RateLimiter = { take: () => new Promise<boolean>(() => undefined) };

    it(`answers failed after ${RATE_LIMIT_TIMEOUT_MS} ms, logging Timeout`, async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const guarded = guardedLimits({ ...noLimits, address: silent });
      let outcome: string | undefined;
      const answer = guarded.address('MARKER-7f3a').then((o) => (outcome = o));
      await vi.advanceTimersByTimeAsync(RATE_LIMIT_TIMEOUT_MS - 1);
      expect(outcome).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await answer;
      expect(outcome).toBe('failed');
      expect(log.mock.calls).toStrictEqual([['neuron_rate_limit_error', 'Timeout']]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('takes an answer that comes in time, and clears its timer whichever way it ends', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const later = (answer: () => Promise<boolean>): RateLimiter => ({
        take: () =>
          new Promise<boolean>((resolve, reject) => {
            setTimeout(() => answer().then(resolve, reject), RATE_LIMIT_TIMEOUT_MS - 1);
          }),
      });
      const guarded = guardedLimits({
        address: later(async () => false),
        addressSignIn: later(() => Promise.reject(new Error('down'))),
        fleetSignIn: allowAll,
      });
      const refused = guarded.address('k');
      const failed = guarded.addressSignIn('k');
      await vi.advanceTimersByTimeAsync(RATE_LIMIT_TIMEOUT_MS - 1);
      expect(await refused).toBe('refused');
      expect(await failed).toBe('failed');
      expect(await guarded.fleetSignIn('k')).toBe('allowed');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('ignores an answer that comes too late, a rejection included', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      let reject = (_: Error) => undefined as void;
      const late: RateLimiter = {
        take: () => new Promise<boolean>((_, fail) => (reject = fail)),
      };
      const guarded = guardedLimits({ ...noLimits, fleetSignIn: late });
      const answer = guarded.fleetSignIn('k');
      await vi.advanceTimersByTimeAsync(RATE_LIMIT_TIMEOUT_MS);
      expect(await answer).toBe('failed');
      reject(new TypeError('MARKER-7f3a'));
      await vi.advanceTimersByTimeAsync(0);
      expect(log.mock.calls).toStrictEqual([['neuron_rate_limit_error', 'Timeout']]);
    });
  });
});
