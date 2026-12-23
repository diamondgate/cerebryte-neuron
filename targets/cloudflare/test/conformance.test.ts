// The conformance suite against the Worker as it serves, inside workerd, with vitest.config.ts's
// fleets and test-only operator token, behind its rate limit bindings. Miniflare counts each
// binding exactly, in windows of a minute aligned to the clock, and apart for each test file; a
// burst may span two windows, so it is sure to be refused once it is past twice the allowance.
import { conformance } from '@cerebryte-neuron/conformance';
import { STARTING_RATE_LIMITS, VERSION } from '@cerebryte-neuron/core';
import { exports } from 'cloudflare:workers';
import vector from '../../../spec/engine/session.json' with { type: 'json' };

/** The test-only operator token vitest.config.ts binds as the secret NEURON_OPERATOR_TOKEN. */
const OPERATOR_TOKEN = 'TEST-ONLY-FAKE-OPERATOR-TOKEN-000000000000000000';

conformance({
  fetch: (request) => exports.default.fetch(request),
  fleet: vector.fleet_id.toLowerCase(),
  otherFleet: '0b9e8f4a-2c61-4d3e-9f70-5a1b2c3d4e5f',
  version: VERSION,
  operator: { kind: 'edge', token: OPERATOR_TOKEN },
  limits: {
    addressBurst: 2 * STARTING_RATE_LIMITS.address.limit + 1,
    withAddress: (request, address) => {
      const headers = new Headers(request.headers);
      headers.set('cf-connecting-ip', address);
      return new Request(request, { headers });
    },
  },
});
