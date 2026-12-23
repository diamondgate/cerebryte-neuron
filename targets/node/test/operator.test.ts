// The operator listener's handler alone, as if bound to an address the tests cannot bind to: which
// Host it serves. The listener as startNeuron starts it is server.test.ts's.
import {
  MetricRegistry,
  neuronCatalogue,
  operatorStatusBody,
  parseConfig,
} from '@cerebryte-neuron/core';
import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { operatorHandler } from '../src/operator.js';

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

/** The status line of the answer to GET /status with `host`, from a handler bound to `bound`. */
async function status(bound: AddressInfo, host: string): Promise<string> {
  const metrics = new MetricRegistry(neuronCatalogue, 0);
  const config = parseConfig('{"fleets":[]}');
  const bindings = {
    limits: { address: 'bound', addressSignIn: 'bound', fleetSignIn: 'bound' },
    metrics: 'bound',
  } as const;
  const server = createServer(
    operatorHandler(operatorStatusBody(config, bindings), metrics, bound),
  );
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const socket = connect((server.address() as AddressInfo).port, '127.0.0.1');
  let received = '';
  socket.on('data', (chunk: Buffer) => (received += chunk.toString('latin1')));
  socket.write(`GET /status HTTP/1.1\r\nhost: ${host}\r\nconnection: close\r\n\r\n`);
  await new Promise((resolve) => socket.once('close', resolve));
  return received.split('\r\n')[0] ?? '';
}

describe('the operator handler', () => {
  const on80 = { address: '127.0.0.1', family: 'IPv4', port: 80 };
  const on6 = { address: '::1', family: 'IPv6', port: 80 };

  it.each([
    [on80, '127.0.0.1'],
    [on80, '127.0.0.1:80'],
    [on80, 'localhost'],
    [on80, 'localhost:80'],
    [on6, '[::1]'],
    [on6, '[::1]:80'],
    [on6, 'localhost'],
  ])('serves, on port 80 of %o, a Host of %s', async (bound, host) => {
    expect(await status(bound, host)).toBe('HTTP/1.1 200 OK');
  });

  it.each([
    [on80, '127.0.0.1:8080'],
    [on80, 'neuron.example.com'],
    [on6, '::1'],
    [{ address: '127.0.0.1', family: 'IPv4', port: 9090 }, '127.0.0.1'],
    [{ address: '127.0.0.1', family: 'IPv4', port: 9090 }, 'localhost'],
  ])('answers, on %o, a Host of %s 404', async (bound, host) => {
    expect(await status(bound, host)).toBe('HTTP/1.1 404 Not Found');
  });
});
