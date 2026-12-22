// The rate limit bindings, inside workerd: each is bound at core's starting allowance, the Worker
// keys each as core does, and a limit with no binding refuses nothing. Miniflare counts each
// binding exactly, in windows aligned to the clock, so each test that spends an allowance first
// waits out a window about to end.
import {
  allowAll,
  createApp,
  parseConfig,
  RATE_LIMIT_TIMEOUT_MS,
  STARTING_RATE_LIMITS,
} from '@cerebryte-neuron/core';
import { env, exports } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import vector from '../../../spec/engine/session.json' with { type: 'json' };
import { bindingLimiter } from '../src/limits.js';

const FLEET = vector.fleet_id.toLowerCase();
const UNLISTED = '9d3f2a10-7b4c-4e8d-a1f2-6c5b4a3d2e1f';
const SIGNED_OBJECT = 'application/vnd.cerebryte.signed-object';
const hello = Uint8Array.from(atob(vector.objects.hello), (c) => c.charCodeAt(0));

const fetchFrom = (address: string, path: string, init: RequestInit = {}) =>
  exports.default.fetch(
    new Request(`https://neuron.test${path}`, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), 'cf-connecting-ip': address },
    }),
  );
const helloFrom = (address: string) =>
  fetchFrom(address, `/v1/fleets/${FLEET}/sessions`, {
    method: 'POST',
    body: hello,
    headers: { 'content-type': SIGNED_OBJECT },
  });
const responderFrom = (address: string, fleet = FLEET) =>
  fetchFrom(address, `/v1/fleets/${fleet}/sessions/responder`);

/** Waits, when the minute's window is about to end, for the next one to begin. */
async function freshWindow() {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < 5_000) await new Promise((resolve) => setTimeout(resolve, left + 250));
}

/** Takes from `binding` for `key` until it refuses, at most `most` times: how many it allowed. */
async function spend(binding: RateLimit, key: string, most = 1_000) {
  let allowed = 0;
  while (allowed < most && (await binding.limit({ key })).success) allowed++;
  return allowed;
}

async function expectRateLimited(res: Response) {
  expect(res.status).toBe(429);
  expect(res.headers.get('retry-after')).toBe('10');
  expect(await res.text()).toBe(JSON.stringify({ reason: 'rate_limited' }));
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('bindingLimiter', () => {
  it('refuses nothing when the deployment binds no limit', () => {
    expect(bindingLimiter(undefined)).toBe(allowAll);
  });

  it("answers its binding's decision for the key it is given", async () => {
    const keys: string[] = [];
    const binding = (success: boolean): RateLimit => ({
      limit: async (options) => {
        keys.push(JSON.stringify(options));
        return { success };
      },
    });
    expect(await bindingLimiter(binding(true)).take('a')).toBe(true);
    expect(await bindingLimiter(binding(false)).take('b')).toBe(false);
    expect(keys).toStrictEqual(['{"key":"a"}', '{"key":"b"}']);
  });

  it('passes a failing binding on, for the edge to let through', async () => {
    const failing: RateLimit = { limit: () => Promise.reject(new TypeError('down')) };
    await expect(bindingLimiter(failing).take('a')).rejects.toThrow(TypeError);
  });

  it('lets a request through once a binding has not answered in time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const silent = bindingLimiter({ limit: () => new Promise<RateLimitOutcome>(() => undefined) });
    const app = createApp(parseConfig(JSON.stringify({ fleets: [{ id: FLEET }] })), undefined, {
      limits: { address: silent, addressSignIn: allowAll, fleetSignIn: allowAll },
      clientAddress: (c) => c.req.header('cf-connecting-ip'),
    });
    const answer = app.request(
      new Request(`https://neuron.test/v1/fleets/${FLEET}/sessions/responder`, {
        headers: { 'cf-connecting-ip': '192.0.2.50' },
      }),
    );
    await vi.advanceTimersByTimeAsync(RATE_LIMIT_TIMEOUT_MS);
    expect((await answer).status).toBe(503);
    expect(log.mock.calls).toStrictEqual([['neuron_rate_limit_error', 'Timeout']]);
  });
});

describe('the rate limit bindings', () => {
  it.each([
    ['NEURON_LIMIT_ADDRESS', () => env.NEURON_LIMIT_ADDRESS, STARTING_RATE_LIMITS.address],
    [
      'NEURON_LIMIT_ADDRESS_SIGN_IN',
      () => env.NEURON_LIMIT_ADDRESS_SIGN_IN,
      STARTING_RATE_LIMITS.addressSignIn,
    ],
    [
      'NEURON_LIMIT_FLEET_SIGN_IN',
      () => env.NEURON_LIMIT_FLEET_SIGN_IN,
      STARTING_RATE_LIMITS.fleetSignIn,
    ],
  ])('binds %s at the starting allowance', { timeout: 15_000 }, async (name, binding, start) => {
    expect(start.periodSeconds).toBe(60);
    await freshWindow();
    expect(await spend(binding(), `bound-${name}`)).toBe(start.limit);
    // Each binding counts on its own.
    for (const other of [
      env.NEURON_LIMIT_ADDRESS,
      env.NEURON_LIMIT_ADDRESS_SIGN_IN,
      env.NEURON_LIMIT_FLEET_SIGN_IN,
    ]) {
      if (other !== binding())
        expect((await other.limit({ key: `bound-${name}` })).success).toBe(true);
    }
  });
});

describe('the worker, behind its limits', () => {
  it(
    'refuses an address past its allowance, whatever it asks for but health',
    { timeout: 15_000 },
    async () => {
      await freshWindow();
      const address = '192.0.2.40';
      for (let i = 0; i < STARTING_RATE_LIMITS.address.limit; i++) {
        expect((await responderFrom(address)).status).toBe(503);
      }
      await expectRateLimited(await responderFrom(address));
      await expectRateLimited(await responderFrom(address, UNLISTED));
      await expectRateLimited(await fetchFrom(address, '/nope'));
      expect((await fetchFrom(address, '/health')).status).toBe(200);
      expect((await responderFrom('192.0.2.41')).status).toBe(503);
    },
  );

  it('keys an IPv6 address by its /64', { timeout: 15_000 }, async () => {
    await freshWindow();
    await spend(env.NEURON_LIMIT_ADDRESS, '2001:db8:5:6::/64');
    await expectRateLimited(await responderFrom('2001:db8:5:6:a:b:c:d'));
    await expectRateLimited(await responderFrom('2001:DB8:5:6::1'));
    expect((await responderFrom('2001:db8:5:7::1')).status).toBe(503);
  });

  it(
    'refuses an address past its sign-in allowance, and only its hellos',
    { timeout: 15_000 },
    async () => {
      await freshWindow();
      const address = '198.51.100.20';
      for (let i = 0; i < STARTING_RATE_LIMITS.addressSignIn.limit; i++) {
        expect((await helloFrom(address)).status).toBe(503);
      }
      await expectRateLimited(await helloFrom(address));
      expect((await responderFrom(address)).status).toBe(503);
      expect((await helloFrom('198.51.100.21')).status).toBe(503);
    },
  );

  it(
    'refuses a fleet past its sign-in allowance, from any address',
    { timeout: 15_000 },
    async () => {
      await freshWindow();
      await spend(env.NEURON_LIMIT_FLEET_SIGN_IN, FLEET);
      await expectRateLimited(await helloFrom('203.0.113.30'));
      await expectRateLimited(await helloFrom('2001:db8:30::1'));
      expect((await responderFrom('203.0.113.30')).status).toBe(503);
    },
  );
});
