// The conformance suite against the edge as core builds it, in process, with the session vectors'
// fleet and another served, every rate limit an in-memory token bucket at its starting allowance,
// and a test-only operator token. Each bucket's clock never moves, so nothing refills and every
// limit counts exactly: the suite's burst is refused at the first request past the allowance.
import { conformance } from '@cerebryte-neuron/conformance';
import { describe } from 'vitest';
import vector from '../../../spec/engine/session.json' with { type: 'json' };
import { createApp, type EdgeOptions } from './app.js';
import { parseConfig } from './config.js';
import { STARTING_MAXIMUM_KEYS, STARTING_RATE_LIMITS, type RateLimits } from './limits/limiter.js';
import { tokenBucket } from './limits/token-bucket.js';
import { VERSION } from './version.js';

const FLEET = vector.fleet_id.toLowerCase();
const OTHER = '0b9e8f4a-2c61-4d3e-9f70-5a1b2c3d4e5f';
/** An operator token for tests only, plainly not one any deployment holds. */
const OPERATOR_TOKEN = 'TEST-ONLY-FAKE-OPERATOR-TOKEN-000000000000000000';
/** Where these tests put the client's address; a target that serves sockets takes it from those. */
const ADDRESS_HEADER = 'x-client-address';
const config = parseConfig(JSON.stringify({ fleets: [{ id: FLEET }, { id: OTHER }] }));
const allBound = { address: 'bound', addressSignIn: 'bound', fleetSignIn: 'bound' } as const;

/** Each limit at its starting allowance, on a clock that never moves. */
function startingLimits(): RateLimits {
  const bucket = ({ limit, periodSeconds }: { limit: number; periodSeconds: number }) =>
    tokenBucket({
      capacity: limit,
      refillPerSecond: limit / periodSeconds,
      maxKeys: STARTING_MAXIMUM_KEYS,
      clock: () => 0,
    });
  return {
    address: bucket(STARTING_RATE_LIMITS.address),
    addressSignIn: bucket(STARTING_RATE_LIMITS.addressSignIn),
    fleetSignIn: bucket(STARTING_RATE_LIMITS.fleetSignIn),
  };
}

const edge = (operator?: EdgeOptions['operator']) => {
  const app = createApp(config, undefined, {
    limits: startingLimits(),
    clientAddress: (c) => c.req.header(ADDRESS_HEADER),
    ...(operator ? { operator } : {}),
  });
  return async (request: Request) => app.fetch(request);
};

describe('the edge, with the operator status on it', () => {
  conformance({
    fetch: edge({ token: OPERATOR_TOKEN, limits: allBound, metrics: 'unbound' }),
    fleet: FLEET,
    otherFleet: OTHER,
    version: VERSION,
    operator: { kind: 'edge', token: OPERATOR_TOKEN },
    limits: {
      // Nothing refills, so the first request past the allowance is refused.
      addressBurst: STARTING_RATE_LIMITS.address.limit + 1,
      withAddress: (request, address) => {
        const headers = new Headers(request.headers);
        headers.set(ADDRESS_HEADER, address);
        return new Request(request, { headers });
      },
    },
  });
});

// As a target that serves the status on a listener of its own builds its edge: with no operator
// status at all, so that the edge answers its path as one it does not serve, the token the
// listener holds included.
describe('the edge, with the operator status apart', () => {
  const listener = createApp(config, undefined, {
    operator: { token: OPERATOR_TOKEN, limits: allBound, metrics: 'unbound' },
  });
  conformance({
    fetch: edge(),
    fleet: FLEET,
    otherFleet: OTHER,
    version: VERSION,
    operator: {
      kind: 'separate',
      token: OPERATOR_TOKEN,
      status: async () =>
        listener.request('/v1/operator/status', {
          headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
        }),
    },
  });
});
