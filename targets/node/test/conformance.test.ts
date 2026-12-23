// The conformance suite against the generic binary as it serves, over sockets, through the raw
// client in client.ts, with the session vectors' fleet and another served, and its operator status
// on its own loopback listener, with no token.
//
// Every request reaches the edge from a socket, so every request has an address, the peer's,
// 127.0.0.1. The suite needs its requests to have none, or the address limits off, but for those
// it sends through limits.withAddress. So two Neurons serve it, each started as the binary starts
// one, by startNeuron: the first, for every request but those, with the address limits off and the
// fleet sign-in limit at its starting allowance; the second, for those alone, with every limit at
// its starting allowance and loopback trusted as a proxy, so that the address withAddress gives in
// X-Forwarded-For is the client's, by the binary's own rule. No bucket's clock moves, so nothing
// refills, and the suite's burst is refused at the first request past the allowance.
import { conformance } from '@cerebryte-neuron/conformance';
import {
  allowAll,
  MetricRegistry,
  neuronCatalogue,
  parseConfig,
  parseTrustedProxies,
  STARTING_RATE_LIMITS,
  VERSION,
} from '@cerebryte-neuron/core';
import { afterAll } from 'vitest';
import vector from '../../../spec/engine/session.json' with { type: 'json' };
import { startingLimits } from '../src/limits.js';
import { startNeuron } from '../src/server.js';
import { send } from './client.js';

const FLEET = vector.fleet_id.toLowerCase();
const OTHER = '0b9e8f4a-2c61-4d3e-9f70-5a1b2c3d4e5f';
const loopback = { host: '127.0.0.1', port: 0 };
const neuron = (limits: ReturnType<typeof startingLimits>, trustedProxies: string | undefined) =>
  startNeuron({
    config: parseConfig(JSON.stringify({ fleets: [{ id: FLEET }, { id: OTHER }] })),
    listen: loopback,
    operatorListen: loopback,
    trustedProxies: parseTrustedProxies(trustedProxies),
    limits,
    metrics: new MetricRegistry(neuronCatalogue, 0),
    maxConnections: 1024,
  });

const unaddressed = await neuron(
  { ...startingLimits(() => 0), address: allowAll, addressSignIn: allowAll },
  undefined,
);
const proxied = await neuron(
  startingLimits(() => 0),
  '127.0.0.1, ::1',
);
afterAll(() => Promise.all([unaddressed.close(0), proxied.close(0)]));

/** The requests limits.withAddress made, for the second Neuron. */
const addressed = new WeakSet<Request>();

conformance({
  fetch: (request) => send((addressed.has(request) ? proxied : unaddressed).address.port, request),
  fleet: FLEET,
  otherFleet: OTHER,
  version: VERSION,
  operator: {
    kind: 'separate',
    status: () => send(unaddressed.operatorAddress.port, new Request('http://127.0.0.1/status')),
  },
  overSocket: true,
  limits: {
    addressBurst: STARTING_RATE_LIMITS.address.limit + 1,
    withAddress: (request, address) => {
      const headers = new Headers(request.headers);
      headers.set('x-forwarded-for', address);
      const forwarded = new Request(request, { headers });
      addressed.add(forwarded);
      return forwarded;
    },
  },
});
