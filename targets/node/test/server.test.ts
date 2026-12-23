// The binary's listeners, in process, as startNeuron starts them, over real sockets: the client's
// address the limits see, what Node's parser refuses and how, bodies cut short, reset or left
// unread, shutting down, and the operator listener. The edge's contract is the conformance
// suite's (conformance.test.ts).
import {
  allowAll,
  MetricRegistry,
  neuronCatalogue,
  parseConfig,
  parseTrustedProxies,
  type RateLimits,
} from '@cerebryte-neuron/core';
import { connect, createServer as createNetServer, type Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import vector from '../../../spec/engine/session.json' with { type: 'json' };
import { startingLimits } from '../src/limits.js';
import { type Neuron, startNeuron } from '../src/server.js';
import { send } from './client.js';

const FLEET = vector.fleet_id.toLowerCase();
const SIGNED_OBJECT = 'application/vnd.cerebryte.signed-object';
const SESSION_FRAME = 'application/vnd.cerebryte.session-frame';
const HELLO = Buffer.from(
  (vector.objects as Record<string, string>)[vector.handshake.hello] ?? '',
  'base64',
);
const responder = `/v1/fleets/${FLEET}/sessions/responder`;
const sessions = `/v1/fleets/${FLEET}/sessions`;
const frames = `/v1/fleets/${FLEET}/sessions/frames`;
const loopback = { host: '127.0.0.1', port: 0 };

const running: Neuron[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(running.splice(0).map((neuron) => neuron.close(0)));
});

/**
 * A proxy elsewhere, trusted unless a test says otherwise, so that the tests' own requests, from
 * loopback, are not warned of as from a proxy no one listed.
 */
const ELSEWHERE = '192.0.2.10';

/** A Neuron as the binary starts one, on loopback, serving FLEET. */
async function start(
  options: { trustedProxies?: string | undefined; limits?: RateLimits } = {},
): Promise<Neuron & { metrics: MetricRegistry }> {
  const metrics = new MetricRegistry(neuronCatalogue, 0);
  const neuron = await startNeuron({
    config: parseConfig(JSON.stringify({ fleets: [{ id: FLEET }] })),
    listen: loopback,
    operatorListen: loopback,
    trustedProxies: parseTrustedProxies(
      'trustedProxies' in options ? options.trustedProxies : ELSEWHERE,
    ),
    limits: options.limits ?? startingLimits(() => 0),
    metrics,
  });
  running.push(neuron);
  return Object.assign(neuron, { metrics });
}

/** A request to the public listener. */
const get = (neuron: Neuron, path: string, init?: RequestInit) =>
  send(neuron.address.port, new Request(`http://127.0.0.1${path}`, init));

/** The value of the sample `series`, as the operator listener's /metrics gives it, or 0. */
async function sample(neuron: Neuron, series: string): Promise<number> {
  const res = await send(neuron.operatorAddress.port, new Request('http://127.0.0.1/metrics'));
  const line = (await res.text()).split('\n').find((l) => l.startsWith(`${series} `));
  return line === undefined ? 0 : Number(line.slice(series.length + 1));
}

/** Until `check` holds, or a second has passed. */
async function eventually(check: () => Promise<boolean>): Promise<void> {
  for (let tries = 0; tries < 100; tries++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('it never held');
}

/** Long enough for the listener to take in what a socket on loopback just sent. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 100));

/** A socket to `port`, everything it receives, and whether the server ended or reset it. */
function raw(port: number) {
  const socket = connect(port, '127.0.0.1');
  let received = '';
  let resolveClosed: () => void;
  const closed = new Promise<void>((resolve) => (resolveClosed = resolve));
  socket.on('data', (chunk: Buffer) => (received += chunk.toString('latin1')));
  socket.on('error', () => undefined);
  socket.on('close', () => resolveClosed());
  return {
    socket,
    closed,
    received: () => received,
    /** Until `pattern` is received. */
    async waitFor(pattern: RegExp): Promise<string> {
      await eventually(async () => pattern.test(received));
      return received;
    },
  };
}

/** A limiter that lets everything through and keeps each key it was asked for. */
function recording(): { keys: string[]; limits: RateLimits } {
  const keys: string[] = [];
  const address = { take: async (key: string) => (keys.push(key), true) };
  return { keys, limits: { address, addressSignIn: allowAll, fleetSignIn: allowAll } };
}

describe("the client's address", () => {
  const forwarded = (neuron: Neuron, ...values: string[]) => {
    const connection = raw(neuron.address.port);
    const headers = values.map((value) => `x-forwarded-for: ${value}\r\n`).join('');
    connection.socket.write(`GET ${responder} HTTP/1.1\r\nhost: a\r\n${headers}\r\n`);
    return connection.waitFor(/fleet_link_down/);
  };

  it('is the peer, whatever X-Forwarded-For says, from a peer not trusted', async () => {
    const { keys, limits } = recording();
    const neuron = await start({ limits });
    await forwarded(neuron, '203.0.113.7');
    await get(neuron, responder, {
      headers: { forwarded: 'for=203.0.113.8', 'x-real-ip': '203.0.113.9' },
    });
    expect(keys).toStrictEqual(['127.0.0.1', '127.0.0.1']);
  });

  it('is what a trusted proxy forwarded, by the rightmost untrusted entry', async () => {
    const { keys, limits } = recording();
    const neuron = await start({ limits, trustedProxies: '127.0.0.1, 192.0.2.10' });
    await forwarded(neuron, '198.51.100.99, 203.0.113.7');
    await forwarded(neuron, '198.51.100.99, 203.0.113.7, 192.0.2.10');
    await forwarded(neuron, '198.51.100.99', '203.0.113.7');
    await forwarded(neuron, '::ffff:203.0.113.7');
    await forwarded(neuron, '[2001:db8:1:2::7]');
    expect(keys).toStrictEqual([
      '203.0.113.7',
      '203.0.113.7',
      '203.0.113.7',
      '203.0.113.7',
      '2001:db8:1:2::/64',
    ]);
  });

  it("is the trusted proxy's own when it forwards nothing it can read", async () => {
    const { keys, limits } = recording();
    const neuron = await start({ limits, trustedProxies: '127.0.0.1' });
    await get(neuron, responder);
    await forwarded(neuron, '198.51.100.99, garbage');
    await forwarded(neuron, '203.0.113.7:443');
    await get(neuron, responder, {
      headers: { forwarded: 'for=203.0.113.8', 'x-real-ip': '203.0.113.9' },
    });
    expect(keys).toStrictEqual(['127.0.0.1', '127.0.0.1', '127.0.0.1', '127.0.0.1']);
  });

  it('limits a client behind a trusted proxy by its own address', async () => {
    const neuron = await start({ trustedProxies: '127.0.0.1' });
    const from = (address: string) =>
      get(neuron, responder, { headers: { 'x-forwarded-for': address } });
    for (let i = 0; i < 120; i++) expect((await from('203.0.113.7')).status).toBe(503);
    expect((await from('203.0.113.7')).status).toBe(429);
    expect((await from('203.0.113.8')).status).toBe(503);
  });

  it('is the peer, whatever X-Forwarded-For says, with no proxy trusted', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { keys, limits } = recording();
    const neuron = await start({ limits, trustedProxies: undefined });
    await forwarded(neuron, '203.0.113.7');
    expect(keys).toStrictEqual(['127.0.0.1']);
  });

  it('warns once, by the setting, when no proxy is trusted and a request comes from loopback', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const neuron = await start({ trustedProxies: undefined });
    await get(neuron, responder);
    await get(neuron, responder);
    expect(error.mock.calls).toStrictEqual([
      [
        'neuron_config_warning',
        'NEURON_TRUSTED_PROXIES',
        'unset while a request came from loopback: clients behind a proxy share one allowance',
      ],
    ]);
  });

  it('does not warn when a proxy is trusted', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const neuron = await start({ trustedProxies: ELSEWHERE });
    await get(neuron, responder);
    expect(error).not.toHaveBeenCalled();
  });
});

describe('what the parser refuses', () => {
  const refused = async (request: string) => {
    const neuron = await start();
    const connection = raw(neuron.address.port);
    connection.socket.write(request);
    await connection.closed;
    return { neuron, answer: connection.received() };
  };
  const post = (headers: string) =>
    `POST ${sessions} HTTP/1.1\r\nhost: a\r\ncontent-type: ${SIGNED_OBJECT}\r\n${headers}\r\n`;

  it.each([
    ['letters', 'content-length: abc\r\n'],
    ['a sign', 'content-length: -1\r\n'],
    ['a list', 'content-length: 1, 1\r\n'],
    ['nothing', 'content-length: \r\n'],
    ['two of them', 'content-length: 1\r\ncontent-length: 1\r\n'],
  ])(
    'answers a Content-Length of %s 400 body_unreadable, and closes, as the edge would',
    async (_, headers) => {
      const { neuron, answer } = await refused(`${post(headers)}x`);
      expect(answer).toMatch(/^HTTP\/1\.1 400 Bad Request\r\n/);
      expect(answer).toMatch(/\r\nconnection: close\r\n/);
      expect(answer).toMatch(/\r\ncontent-type: application\/json\r\n/);
      expect(answer.endsWith('\r\n\r\n{"reason":"body_unreadable"}')).toBe(true);
      expect(await sample(neuron, 'neuron_http_errors_total{error="content_length"}')).toBe(1);
    },
  );

  it('answers a Content-Length of digits too many to read 413 body_too_large', async () => {
    const { answer } = await refused(post(`content-length: ${'9'.repeat(40)}\r\n`));
    expect(answer).toMatch(/^HTTP\/1\.1 413 Payload Too Large\r\n/);
    expect(answer.endsWith('\r\n\r\n{"reason":"body_too_large"}')).toBe(true);
  });

  it('answers headers past the bound 431, without a body', async () => {
    const { neuron, answer } = await refused(post(`x-filler: ${'a'.repeat(20_000)}\r\n`));
    expect(answer).toMatch(/^HTTP\/1\.1 431 /);
    expect(answer.endsWith('content-length: 0\r\n\r\n')).toBe(true);
    expect(await sample(neuron, 'neuron_http_errors_total{error="header_overflow"}')).toBe(1);
  });

  it.each([
    ['a request line that is not one', 'NOPE\r\n\r\n'],
    ['a header that is not one', 'GET /health HTTP/1.1\r\nhost: a\r\nnot a header\r\n\r\n'],
  ])('answers %s 400, without a body', async (_, request) => {
    const { neuron, answer } = await refused(request);
    expect(answer).toMatch(/^HTTP\/1\.1 400 Bad Request\r\n/);
    expect(answer).not.toMatch(/reason/);
    expect(await sample(neuron, 'neuron_http_errors_total{error="other"}')).toBe(1);
  });

  it.each([
    ['a target in absolute form', 'GET http://neuron.example.com/health HTTP/1.1'],
    ['TRACE, which the Fetch API forbids', 'TRACE /health HTTP/1.1'],
  ])('answers %s 400, without reaching the edge', async (_, line) => {
    const { neuron, answer } = await refused(`${line}\r\nhost: a\r\n\r\n`);
    expect(answer).toMatch(/^HTTP\/1\.1 400 Bad Request\r\n/);
    expect(answer).toMatch(/\r\nconnection: close\r\n/);
    expect(await sample(neuron, 'neuron_http_errors_total{error="other"}')).toBe(1);
    expect(
      await sample(neuron, 'neuron_edge_requests_total{operation="health",status="200"}'),
    ).toBe(0);
  });
});

describe('a body that does not arrive whole', () => {
  it('is answered body_unreadable once the client stops part way', async () => {
    const neuron = await start();
    const connection = raw(neuron.address.port);
    connection.socket.write(
      `POST ${sessions} HTTP/1.1\r\nhost: a\r\ncontent-type: ${SIGNED_OBJECT}\r\ncontent-length: ${HELLO.length}\r\n\r\n`,
    );
    connection.socket.end(HELLO.subarray(0, 100));
    await connection.closed;
    expect(connection.received()).toMatch(/^HTTP\/1\.1 400 /);
    expect(connection.received().endsWith('{"reason":"body_unreadable"}')).toBe(true);
    expect(await sample(neuron, 'neuron_http_errors_total{error="incomplete"}')).toBe(1);
  });

  it('is answered body_unreadable, and leaves nothing waiting, when the client resets', async () => {
    const neuron = await start();
    const connection = raw(neuron.address.port);
    connection.socket.write(
      `POST ${frames} HTTP/1.1\r\nhost: a\r\ncontent-type: ${SESSION_FRAME}\r\ncontent-length: 100000\r\n\r\n`,
    );
    connection.socket.write(Buffer.alloc(1000));
    await settled();
    connection.socket.resetAndDestroy();
    await eventually(
      async () =>
        (await sample(
          neuron,
          'neuron_edge_rejects_total{operation="frame",reason="body_unreadable"}',
        )) === 1,
    );
    // The connection is gone: closing waits for nothing.
    const started = performance.now();
    await neuron.close(10_000);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('a body the edge answers before it arrives', () => {
  it('is drained, and the connection serves the next request', async () => {
    const neuron = await start();
    const connection = raw(neuron.address.port);
    const tooLong = 16 * 1024 + 1;
    connection.socket.write(
      `POST ${sessions} HTTP/1.1\r\nhost: a\r\ncontent-type: ${SIGNED_OBJECT}\r\ncontent-length: ${tooLong}\r\n\r\n`,
    );
    const first = await connection.waitFor(/body_too_large/);
    expect(first).toMatch(/^HTTP\/1\.1 413 /);
    expect(first).not.toMatch(/connection: close/i);
    connection.socket.write(Buffer.alloc(tooLong));
    connection.socket.write('GET /health HTTP/1.1\r\nhost: a\r\n\r\n');
    const both = await connection.waitFor(/\{"status":"ok"\}/);
    expect(both.match(/HTTP\/1\.1 \d{3} /g)).toStrictEqual(['HTTP/1.1 413 ', 'HTTP/1.1 200 ']);
    connection.socket.destroy();
  });

  it('closes the connection once more than 8 MiB of it are dropped', async () => {
    const neuron = await start();
    const connection = raw(neuron.address.port);
    connection.socket.write(
      `POST ${frames} HTTP/1.1\r\nhost: a\r\ncontent-type: ${SESSION_FRAME}\r\ncontent-length: ${2 ** 40}\r\n\r\n`,
    );
    await connection.waitFor(/body_too_large/);
    const chunk = Buffer.alloc(64 * 1024);
    let sent = 0;
    while (!connection.socket.destroyed && sent <= 16 * 1024 * 1024) {
      if (!connection.socket.write(chunk)) await drained(connection.socket);
      sent += chunk.length;
    }
    await connection.closed;
    expect(sent).toBeGreaterThan(8 * 1024 * 1024);
    expect(sent).toBeLessThanOrEqual(16 * 1024 * 1024);
  });
});

describe('closing', () => {
  it('lets a request in flight finish, closing its connection, and takes no new one', async () => {
    const neuron = await start();
    const connection = raw(neuron.address.port);
    connection.socket.write(
      `POST ${sessions} HTTP/1.1\r\nhost: a\r\ncontent-type: ${SIGNED_OBJECT}\r\ncontent-length: ${HELLO.length}\r\n\r\n`,
    );
    connection.socket.write(HELLO.subarray(0, 100));
    await settled();
    const closed = neuron.close(10_000);
    await expect(get(neuron, '/health')).rejects.toThrow();
    connection.socket.write(HELLO.subarray(100));
    await Promise.all([closed, connection.closed]);
    expect(connection.received()).toMatch(/^HTTP\/1\.1 503 /);
    expect(connection.received()).toMatch(/\r\nconnection: close\r\n/i);
    expect(connection.received().endsWith('{"reason":"fleet_link_down"}')).toBe(true);
  });

  it('closes a request that does not finish in time', async () => {
    const neuron = await start();
    const connection = raw(neuron.address.port);
    connection.socket.write(
      `POST ${sessions} HTTP/1.1\r\nhost: a\r\ncontent-type: ${SIGNED_OBJECT}\r\ncontent-length: ${HELLO.length}\r\n\r\n`,
    );
    await settled();
    const started = performance.now();
    await neuron.close(200);
    await connection.closed;
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe('the operator listener', () => {
  const operator = (neuron: Neuron, path: string, method = 'GET') =>
    send(neuron.operatorAddress.port, new Request(`http://127.0.0.1${path}`, { method }));

  it('serves the status, every limit and the metrics bound, uncached', async () => {
    const neuron = await start();
    const res = await operator(neuron, '/status');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toMatchObject({
      fleets: [{ id: FLEET, link: 'down' }],
      limits: { address: 'bound', addressSignIn: 'bound', fleetSignIn: 'bound' },
      metrics: 'bound',
    });
  });

  it("serves the edge's metrics in the Prometheus text format, uncached", async () => {
    const neuron = await start({ trustedProxies: '127.0.0.1' });
    await get(neuron, '/health');
    const res = await operator(neuron, '/metrics');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/plain; version=0.0.4; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.text()).toContain(
      'neuron_edge_requests_total{operation="health",status="200"} 1\n',
    );
  });

  it.each([
    ['/', 'GET'],
    ['/status/', 'GET'],
    ['/status?x=1', 'GET'],
    ['/metrics/', 'GET'],
    ['/v1/operator/status', 'GET'],
    ['/status', 'HEAD'],
    ['/status', 'POST'],
    ['/metrics', 'DELETE'],
  ])('answers %s by %s 404, with no body', async (path, method) => {
    const neuron = await start();
    const res = await operator(neuron, path, method);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe('');
  });

  it.each(['/status', '/metrics'])(
    'is never reached on the public listener: %s there is an unknown path',
    async (path) => {
      const neuron = await start({ trustedProxies: '127.0.0.1' });
      const unknown = await get(neuron, '/nope');
      const res = await get(neuron, path);
      expect(res.status).toBe(404);
      expect([...res.headers]).toStrictEqual([...unknown.headers]);
      expect(await res.text()).toBe(await unknown.text());
    },
  );
});

it('starts neither listener when one cannot listen', async () => {
  const taken = createNetServer();
  await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve));
  const port = (taken.address() as { port: number }).port;
  try {
    await expect(
      startNeuron({
        config: parseConfig('{"fleets":[]}'),
        listen: loopback,
        operatorListen: { host: '127.0.0.1', port },
        trustedProxies: parseTrustedProxies(undefined),
        limits: startingLimits(() => 0),
        metrics: new MetricRegistry(neuronCatalogue, 0),
      }),
    ).rejects.toMatchObject({ code: 'EADDRINUSE' });
  } finally {
    taken.close();
  }
});

function drained(socket: Socket): Promise<void> {
  return new Promise((resolve) => {
    const go = () => {
      socket.off('drain', go);
      socket.off('close', go);
      resolve();
    };
    socket.on('drain', go);
    socket.on('close', go);
  });
}
