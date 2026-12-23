// createApp's own behaviour, in process: what it records, logs and limits, how it reads a body,
// and how its configuration and options shape its answers. The edge's contract, as every target
// serves it, is the conformance suite's (src/conformance.test.ts).
import { afterEach, describe, expect, it, vi } from 'vitest';
import vector from '../../../spec/engine/session.json' with { type: 'json' };
import pin from '../../../spec/engine/PIN.json' with { type: 'json' };
import core from '../package.json' with { type: 'json' };
import { createApp, type OperatorOptions, operatorStatusBody } from './app.js';
import { parseConfig } from './config.js';
import {
  noLimits,
  RATE_LIMIT_TIMEOUT_MS,
  type RateLimiter,
  type RateLimits,
} from './limits/limiter.js';
import { tokenBucket } from './limits/token-bucket.js';
import { encodeJsonMetrics, encodePrometheusText } from './metrics/encoders.js';
import { type AnsweredRequest, neuronCatalogue } from './metrics/catalogue.js';
import { MetricRegistry } from './metrics/registry.js';
import type { MetricsSink } from './metrics/sink.js';
import { edgeProblems } from './problem.js';
import { bytes } from './protocol/signed-object.fixtures.js';

// The session vectors' fleet, in its one spelling, and another fleet both served.
const FLEET = vector.fleet_id.toLowerCase();
const OTHER = '0b9e8f4a-2c61-4d3e-9f70-5a1b2c3d4e5f';
/** A well-formed fleet id this Neuron does not serve. */
const UNLISTED = '9d3f2a10-7b4c-4e8d-a1f2-6c5b4a3d2e1f';
const MAXIMUM_HELLO = 16 * 1024;
const MAXIMUM_FRAME = 4_195_471;
const SIGNED_OBJECT = 'application/vnd.cerebryte.signed-object';
const SESSION_FRAME = 'application/vnd.cerebryte.session-frame';

const app = createApp(parseConfig(JSON.stringify({ fleets: [{ id: FLEET }, { id: OTHER }] })));

const objects: Record<string, string> = vector.objects;
const object = (name: string) => {
  const encoded = objects[name];
  if (encoded === undefined) throw new Error(`no object named ${name}`);
  return bytes(encoded);
};

const responder = (fleet: string) => `/v1/fleets/${fleet}/sessions/responder`;
const sessions = (fleet: string) => `/v1/fleets/${fleet}/sessions`;
const frames = (fleet: string) => `/v1/fleets/${fleet}/sessions/frames`;

const post = (
  path: string,
  body: Uint8Array<ArrayBuffer>,
  type: string | null,
  headers: Record<string, string> = {},
) =>
  app.request(path, {
    method: 'POST',
    body,
    headers: { ...(type === null ? {} : { 'content-type': type }), ...headers },
  });

/** A body of `chunks` chunks that counts those it was asked for, and whether it was cancelled. */
function countedBody(chunk: number, chunks: number) {
  const counter = { pulls: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (counter.pulls === chunks) return controller.close();
      counter.pulls++;
      controller.enqueue(new Uint8Array(chunk).fill(0x5a));
    },
    cancel() {
      counter.cancelled = true;
    },
  });
  return { counter, stream };
}

/** A finish frame holding the largest plaintext: exactly the largest frame. */
function largestFrame(): Uint8Array<ArrayBuffer> {
  const data = new Uint8Array(MAXIMUM_FRAME);
  const view = new DataView(data.buffer);
  data.set([0, 1, 1]);
  view.setUint32(23, 1120);
  view.setUint32(23 + 4 + 1120, MAXIMUM_FRAME - (23 + 4 + 1120 + 4));
  return data;
}

/** A body that never arrives: a test that reads it never finishes. */
const stalledBody = () =>
  new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => undefined) });

const streamed = (
  path: string,
  type: string,
  stream: ReadableStream,
  headers: Record<string, string> = {},
) =>
  app.request(
    new Request(`http://neuron.test${path}`, {
      method: 'POST',
      body: stream,
      duplex: 'half',
      headers: { 'content-type': type, ...headers },
    } as RequestInit),
  );

/** Every header, as name and value pairs in order. */
function headerList(res: Response): [string, string][] {
  const list: [string, string][] = [];
  res.headers.forEach((value, name) => list.push([name, value]));
  return list;
}

/** Status, every header and the exact body bytes. */
async function snapshot(res: Response) {
  return {
    status: res.status,
    headers: headerList(res),
    body: new Uint8Array(await res.arrayBuffer()),
  };
}

async function expectProblem(res: Response, status: number, reason: string) {
  expect(res.status).toBe(status);
  expect(res.headers.get('content-type')).toBe('application/json');
  expect(await res.text()).toBe(JSON.stringify({ reason }));
}

/** Every limit and the metrics sink bound. */
const allBound = { address: 'bound', addressSignIn: 'bound', fleetSignIn: 'bound' } as const;

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('createApp', () => {
  it('answers with reasons the engine client accepts', () => {
    for (const reason of Object.keys(edgeProblems)) {
      expect(reason).toMatch(/^[a-z][a-z0-9_]{0,63}$/);
    }
  });
});

describe('the edge, for a fleet it does not serve', () => {
  const notFound = () => app.request('/nope');

  it('answers a valid hello for an unlisted fleet as an unknown path', async () => {
    const expected = await snapshot(await notFound());
    const unlisted = createApp(parseConfig(JSON.stringify({ fleets: [{ id: OTHER }] })));
    const res = await unlisted.request(sessions(FLEET), {
      method: 'POST',
      body: object(vector.handshake.hello),
      headers: { 'content-type': SIGNED_OBJECT },
    });
    expect(await snapshot(res)).toStrictEqual(expected);
  });

  it('serves no fleet with an empty allowlist', async () => {
    const empty = createApp(parseConfig('{"fleets":[]}'));
    await expectProblem(await empty.request(responder(FLEET)), 404, 'not_found');
  });
});

describe('the edge, for a served fleet', () => {
  describe.each([
    ['sessions', sessions(FLEET), SIGNED_OBJECT, object(vector.handshake.hello)],
    ['frames', frames(FLEET), SESSION_FRAME, object(vector.handshake.finish)],
  ])('%s', (_, path, type, valid) => {
    // The conformance suite sends the other invalid lengths; an empty one is tested here, in process,
    // since workerd does not hand a Worker an empty Content-Length.
    it('refuses an empty Content-Length with 400 body_unreadable', async () => {
      await expectProblem(
        await post(path, valid, type, { 'content-length': '' }),
        400,
        'body_unreadable',
      );
    });

    it('refuses a body that fails while it is read with 400 body_unreadable', async () => {
      const failing = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(valid.subarray(0, 10));
          controller.error(new Error('connection reset'));
        },
      });
      await expectProblem(await streamed(path, type, failing), 400, 'body_unreadable');
    });

    it('refuses a body whose chunks are not bytes with 400 body_unreadable', async () => {
      const text = new ReadableStream({
        start(controller) {
          controller.enqueue('not bytes');
          controller.close();
        },
      });
      await expectProblem(await streamed(path, type, text), 400, 'body_unreadable');
    });
  });
});

describe('POST /v1/fleets/{fleetId}/sessions', () => {
  const path = sessions(FLEET);

  it('stops reading an undeclared body once it passes the bound', async () => {
    const { counter, stream } = countedBody(1024, (2 * MAXIMUM_HELLO) / 1024);
    await expectProblem(await streamed(path, SIGNED_OBJECT, stream), 413, 'body_too_large');
    expect(counter.pulls).toBeLessThanOrEqual(MAXIMUM_HELLO / 1024 + 2);
    expect(counter.cancelled).toBe(true);
  });
});

describe('POST /v1/fleets/{fleetId}/sessions/frames', () => {
  const path = frames(FLEET);

  it('stops reading an undeclared body once it passes the bound', async () => {
    const chunk = 64 * 1024;
    const { counter, stream } = countedBody(chunk, Math.ceil((2 * MAXIMUM_FRAME) / chunk));
    await expectProblem(await streamed(path, SESSION_FRAME, stream), 413, 'body_too_large');
    expect(counter.pulls).toBeLessThanOrEqual(Math.ceil(MAXIMUM_FRAME / chunk) + 2);
    expect(counter.cancelled).toBe(true);
  });

  /** The length of every buffer of 64 KiB or more made with `new Uint8Array` while `run` runs. */
  async function allocations(run: (sizes: number[]) => Promise<void>): Promise<number[]> {
    const sizes: number[] = [];
    const Real = Uint8Array;
    vi.stubGlobal(
      'Uint8Array',
      new Proxy(Real, {
        construct(target, args, newTarget) {
          const array = Reflect.construct(target, args, newTarget) as Uint8Array;
          if (array.length >= 64 * 1024) sizes.push(array.length);
          return array;
        },
      }),
    );
    try {
      await run(sizes);
    } finally {
      vi.unstubAllGlobals();
    }
    return sizes;
  }

  /**
   * A body sent in 64 KiB chunks, each only when the edge asks for it, until `stopAt` bytes have
   * gone; it then waits for `fail`, which ends the request.
   */
  function pacedBody(data: Uint8Array, stopAt = data.length) {
    let sent = 0;
    let fail = (_: Error) => undefined as void;
    let stalled = () => undefined as void;
    const atStop = new Promise<void>((resolve) => (stalled = resolve));
    const stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          fail = (error) => controller.error(error);
        },
        pull(controller) {
          if (sent >= data.length) return controller.close();
          if (sent >= stopAt) {
            stalled();
            return new Promise<void>(() => undefined);
          }
          controller.enqueue(data.slice(sent, sent + 64 * 1024));
          sent += 64 * 1024;
        },
      },
      // Asked for only when the edge reads, so whatever was sent has been taken in.
      { highWaterMark: 0 },
    );
    return { stream, atStop, sent: () => Math.min(sent, data.length), fail: (e: Error) => fail(e) };
  }

  /** 64 KiB, doubling, up to the largest frame: the buffers a largest frame grows through. */
  const growth = (() => {
    const sizes = [];
    for (let size = 64 * 1024; size < MAXIMUM_FRAME; size *= 2) sizes.push(size);
    return [...sizes, MAXIMUM_FRAME];
  })();

  it.each([
    ['declared', { 'content-length': String(MAXIMUM_FRAME) }],
    ['undeclared', {}],
  ])(
    'grows its buffer with a %s frame of the largest size, ending in one of exactly its size',
    async (_, headers) => {
      const largest = largestFrame();
      const sizes = await allocations(async () => {
        const res = await streamed(path, SESSION_FRAME, pacedBody(largest).stream, headers);
        await expectProblem(res, 503, 'fleet_link_down');
      });
      expect(sizes).toStrictEqual(growth);
    },
  );

  it('allocates nothing for a declared length whose body never arrives', async () => {
    const { stream, atStop, fail } = pacedBody(largestFrame(), 0);
    const sizes = await allocations(async () => {
      const answer = streamed(path, SESSION_FRAME, stream, {
        'content-length': String(MAXIMUM_FRAME),
      });
      await atStop;
      await new Promise((resolve) => setTimeout(resolve, 20));
      fail(new Error('the client went away'));
      await expectProblem(await answer, 400, 'body_unreadable');
    });
    expect(sizes).toStrictEqual([]);
  });

  it('holds at most twice what has arrived, and three times while it grows', async () => {
    const largest = largestFrame();
    const { stream, atStop, sent, fail } = pacedBody(largest, Math.ceil(MAXIMUM_FRAME / 2));
    const sizes = await allocations(async (sizes) => {
      const answer = streamed(path, SESSION_FRAME, stream, {
        'content-length': String(MAXIMUM_FRAME),
      });
      await atStop;
      const received = sent();
      expect(received).toBeGreaterThanOrEqual(MAXIMUM_FRAME / 2);
      // The newest buffer is the one held; the one before it is held only while it is copied.
      const [held = 0, previous = 0] = [...sizes].reverse();
      expect(held).toBeLessThanOrEqual(2 * received);
      expect(held + previous).toBeLessThanOrEqual(3 * received);
      fail(new Error('the client went away'));
      await expectProblem(await answer, 400, 'body_unreadable');
    });
    expect(sizes.at(-1)).toBeLessThan(MAXIMUM_FRAME);
  });

  it('copies a body that came as one chunk in shared memory, rather than failing', async () => {
    const valid = object(vector.handshake.finish);
    const shared = new Uint8Array(new SharedArrayBuffer(valid.length));
    shared.set(valid);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(shared);
        controller.close();
      },
    });
    await expectProblem(await streamed(path, SESSION_FRAME, stream), 503, 'fleet_link_down');
  });
});

describe('a failure of the edge itself', () => {
  it('is answered 500 internal_error, and logs the error name alone', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    class Unreadable extends Request {
      override get body(): never {
        throw new TypeError('MARKER-7f3a in the message');
      }
    }
    const request = new Unreadable(`http://neuron.test${frames(FLEET)}`, {
      method: 'POST',
      headers: { 'content-type': SESSION_FRAME },
    });
    const res = await app.request(request);
    await expectProblem(res, 500, 'internal_error');
    expect(log).toHaveBeenCalledWith('neuron_internal_error', 'TypeError');
    expect(JSON.stringify(log.mock.calls)).not.toContain('MARKER');
  });
});

describe("the edge's metrics", () => {
  const config = parseConfig(JSON.stringify({ fleets: [{ id: FLEET }, { id: OTHER }] }));

  /** An app whose every sample is kept as it was recorded, its duration as `seconds`. */
  function recorded() {
    const samples: unknown[] = [];
    const sink: MetricsSink = {
      increment: (family, labels, amount = 1) =>
        samples.push(['increment', family.exportedName, labels, amount]),
      observe: (family, seconds, labels) => {
        samples.push(['observe', family.exportedName, labels, 'seconds']);
        expect(Number.isFinite(seconds) && seconds >= 0).toBe(true);
      },
    };
    return { app: createApp(config, sink), samples };
  }

  const requests = (operation: string, status: string) => [
    'increment',
    'neuron_edge_requests_total',
    { operation, status },
    1,
  ];
  const rejects = (operation: string, reason: string) => [
    'increment',
    'neuron_edge_rejects_total',
    { operation, reason },
    1,
  ];
  const seconds = (operation: string) => [
    'observe',
    'neuron_edge_request_seconds',
    { operation },
    'seconds',
  ];
  const bytes = (operation: string, amount: number) => [
    'increment',
    'neuron_edge_body_bytes_total',
    { operation },
    amount,
  ];
  const request = (path: string, init?: RequestInit) =>
    new Request(`http://neuron.test${path}`, init);
  const posting = (path: string, type: string, body: BodyInit) =>
    request(path, { method: 'POST', body, headers: { 'content-type': type } });

  const hello = object(vector.handshake.hello);
  const truncated = object(vector.handshake.finish).subarray(0, 30);

  it.each([
    ['health', () => request('/health'), [requests('health', '200'), seconds('health')]],
    [
      'the document',
      () => request('/openapi.json'),
      [requests('openapi', '200'), seconds('openapi')],
    ],
    [
      'the responder',
      () => request(responder(FLEET)),
      [requests('responder', '503'), rejects('responder', 'fleet_link_down'), seconds('responder')],
    ],
    [
      'the responder by HEAD',
      () => request(responder(FLEET), { method: 'HEAD' }),
      [requests('responder', '503'), rejects('responder', 'fleet_link_down'), seconds('responder')],
    ],
    [
      'a hello',
      () => posting(sessions(FLEET), SIGNED_OBJECT, hello),
      [
        requests('hello', '503'),
        rejects('hello', 'fleet_link_down'),
        seconds('hello'),
        bytes('hello', hello.length),
      ],
    ],
    [
      'a hello of another fleet',
      () => posting(sessions(OTHER), SIGNED_OBJECT, hello),
      [
        requests('hello', '403'),
        rejects('hello', 'wrong_fleet'),
        seconds('hello'),
        bytes('hello', hello.length),
      ],
    ],
    [
      'a truncated frame',
      () => posting(frames(FLEET), SESSION_FRAME, truncated),
      [
        requests('frame', '400'),
        rejects('frame', 'malformed_frame'),
        seconds('frame'),
        bytes('frame', truncated.length),
      ],
    ],
    [
      'a frame of another media type, before its body is read',
      () => posting(frames(FLEET), SIGNED_OBJECT, truncated),
      [requests('frame', '415'), rejects('frame', 'unsupported_media_type'), seconds('frame')],
    ],
    [
      'another method on a served path',
      () => request(sessions(FLEET), { method: 'PUT' }),
      [requests('hello', '405'), rejects('hello', 'method_not_allowed'), seconds('hello')],
    ],
    [
      'another method on health',
      () => request('/health', { method: 'POST' }),
      [requests('health', '405'), rejects('health', 'method_not_allowed'), seconds('health')],
    ],
    [
      'an unknown path',
      () => request('/nope'),
      [requests('not_found', '404'), rejects('not_found', 'not_found'), seconds('not_found')],
    ],
  ])('counts %s by operation, status and reason', async (_, make, expected) => {
    const { app, samples } = recorded();
    await app.request(make());
    expect(samples).toStrictEqual(expected);
  });

  it('counts a failure of the edge itself under its operation', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    class Unreadable extends Request {
      override get body(): never {
        throw new TypeError('the body cannot be read');
      }
    }
    const { app, samples } = recorded();
    await app.request(
      new Unreadable(`http://neuron.test${frames(FLEET)}`, {
        method: 'POST',
        headers: { 'content-type': SESSION_FRAME },
      }),
    );
    expect(samples).toStrictEqual([
      requests('frame', '500'),
      rejects('frame', 'internal_error'),
      [
        'increment',
        'neuron_edge_internal_errors_total',
        { operation: 'frame', error: 'TypeError' },
        1,
      ],
      seconds('frame'),
    ]);
  });

  it('counts a failure of the edge itself by its error, and hands it on with the request', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    class Unreadable extends Request {
      override get body(): never {
        throw new RangeError('MARKER-7f3a');
      }
    }
    const registry = new MetricRegistry(neuronCatalogue, 1_700_000_000);
    const records: unknown[] = [];
    const sink: MetricsSink = {
      increment: (family, labels, amount) => registry.increment(family, labels, amount),
      observe: (family, seconds, labels) => registry.observe(family, seconds, labels),
      request: ({ seconds, ...answered }) => {
        expect(Number.isFinite(seconds) && seconds >= 0).toBe(true);
        records.push(answered);
      },
    };
    const app = createApp(config, sink);
    const failing = () =>
      new Unreadable(`http://neuron.test${sessions(FLEET)}`, {
        method: 'POST',
        headers: { 'content-type': SIGNED_OBJECT },
      });
    await expectProblem(await app.request(failing()), 500, 'internal_error');
    await app.request(failing());
    await app.request(request('/health'));
    const family = registry
      .snapshot(1_700_000_100)
      .families.find((f) => f.name === 'neuron_edge_internal_errors_total');
    expect(family?.samples).toStrictEqual([
      { labels: { operation: 'hello', error: 'RangeError' }, value: 2 },
    ]);
    const failed = { operation: 'hello', status: '500', reason: 'internal_error', bodyBytes: 0 };
    expect(records).toStrictEqual([
      { ...failed, error: 'RangeError' },
      { ...failed, error: 'RangeError' },
      { operation: 'health', status: '200', bodyBytes: 0 },
    ]);
  });

  it('counts a failure the edge cannot name as other, answering it the same', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    class Unreadable extends Request {
      override get body(): never {
        const hostile = new TypeError('MARKER-7f3a');
        Object.defineProperty(hostile, 'name', {
          get() {
            throw new Error('MARKER-7f3a');
          },
        });
        throw hostile;
      }
    }
    const { app, samples } = recorded();
    const res = await app.request(
      new Unreadable(`http://neuron.test${frames(FLEET)}`, {
        method: 'POST',
        headers: { 'content-type': SESSION_FRAME },
      }),
    );
    await expectProblem(res, 500, 'internal_error');
    expect(samples).toContainEqual([
      'increment',
      'neuron_edge_internal_errors_total',
      { operation: 'frame', error: 'other' },
      1,
    ]);
  });

  it('answers a failure of the edge itself the same when its sink fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    class Unreadable extends Request {
      override get body(): never {
        throw new TypeError('MARKER-7f3a');
      }
    }
    const fail = () => {
      throw new Error('MARKER-7f3a');
    };
    const failing = createApp(config, { increment: fail, observe: fail, request: fail });
    const res = await failing.request(
      new Unreadable(`http://neuron.test${frames(FLEET)}`, {
        method: 'POST',
        headers: { 'content-type': SESSION_FRAME },
      }),
    );
    await expectProblem(res, 500, 'internal_error');
    expect(log.mock.calls).toStrictEqual([
      ['neuron_internal_error', 'TypeError'],
      ['neuron_metrics_sink_error', 'Error'],
    ]);
  });

  it('counts the body bytes read, the chunk that ran past the bound included', async () => {
    const { app, samples } = recorded();
    const { stream } = countedBody(1024, (2 * MAXIMUM_HELLO) / 1024);
    await app.request(
      request(sessions(FLEET), {
        method: 'POST',
        body: stream,
        duplex: 'half',
        headers: { 'content-type': SIGNED_OBJECT },
      } as RequestInit),
    );
    expect(samples).toContainEqual(bytes('hello', MAXIMUM_HELLO + 1024));
  });

  it('counts no body bytes for a declared length it refuses before reading', async () => {
    const { app, samples } = recorded();
    await app.request(
      request(frames(FLEET), {
        method: 'POST',
        body: stalledBody(),
        duplex: 'half',
        headers: { 'content-type': SESSION_FRAME, 'content-length': String(MAXIMUM_FRAME + 1) },
      } as RequestInit),
    );
    expect(samples).toStrictEqual([
      requests('frame', '413'),
      rejects('frame', 'body_too_large'),
      seconds('frame'),
    ]);
  });

  it('counts a fleet it does not serve exactly as an unknown path', async () => {
    const counted = async (make: () => Request) => {
      const { app, samples } = recorded();
      await app.request(make());
      return samples;
    };
    const expected = await counted(() => request('/nope'));
    for (const make of [
      () => request(responder(UNLISTED)),
      () => request(responder(FLEET.toUpperCase())),
      () => request(`/v1/fleets/${FLEET}/nope`),
      () => request(`${sessions(FLEET)}/`),
      () => request(sessions(UNLISTED), { method: 'PUT' }),
      () => posting(sessions(UNLISTED), SIGNED_OBJECT, hello),
      () => posting(frames(UNLISTED), SESSION_FRAME, truncated),
      () =>
        request(frames(UNLISTED), {
          method: 'POST',
          body: stalledBody(),
          duplex: 'half',
          headers: { 'content-type': SESSION_FRAME },
        } as RequestInit),
    ]) {
      expect(await counted(make)).toStrictEqual(expected);
    }
  });

  it('records nothing a request sent, and only values its catalogue lists', async () => {
    const registry = new MetricRegistry(neuronCatalogue, 1_700_000_000);
    const app = createApp(config, registry);
    const marker = new TextEncoder().encode('MARKER-7f3a');
    for (const path of [
      '/health',
      '/openapi.json',
      responder(FLEET),
      responder(UNLISTED),
      `/v1/fleets/${FLEET}/MARKER-7f3a`,
      '/MARKER-7f3a?MARKER-7f3a',
    ]) {
      await app.request(request(path, { headers: { 'x-marker': 'MARKER-7f3a' } }));
    }
    for (const path of [sessions(FLEET), frames(FLEET), sessions(UNLISTED)]) {
      for (const type of [SIGNED_OBJECT, SESSION_FRAME, 'MARKER-7f3a']) {
        await app.request(posting(`${path}?MARKER-7f3a`, type, marker));
      }
    }
    const snapshot = registry.snapshot(1_700_000_100);
    const families = snapshot.families.map((f) => f.name);
    expect(families).not.toContain('neuron_metrics_series_dropped_total');
    for (const text of [encodePrometheusText(snapshot), encodeJsonMetrics(snapshot)]) {
      for (const sent of [FLEET, UNLISTED, 'MARKER', '/v1', 'fleets', 'neuron.test']) {
        expect(text).not.toContain(sent);
      }
    }
  });

  it('hands a sink that keeps one record per request each answer once, after its samples', async () => {
    const records: unknown[] = [];
    const sink: MetricsSink = {
      increment: () => records.push('sample'),
      observe: () => records.push('sample'),
      request: ({ seconds, ...answered }) => {
        expect(Number.isFinite(seconds) && seconds >= 0).toBe(true);
        records.push(answered);
      },
    };
    const app = createApp(config, sink);
    await app.request(posting(sessions(FLEET), SIGNED_OBJECT, hello));
    await app.request(request('/health'));
    await app.request(request(responder(UNLISTED)));
    expect(records).toStrictEqual([
      'sample',
      'sample',
      'sample',
      'sample',
      { operation: 'hello', status: '503', reason: 'fleet_link_down', bodyBytes: hello.length },
      'sample',
      'sample',
      { operation: 'health', status: '200', bodyBytes: 0 },
      'sample',
      'sample',
      'sample',
      { operation: 'not_found', status: '404', reason: 'not_found', bodyBytes: 0 },
    ]);
  });

  it('answers exactly the same when its sink fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fail = () => {
      throw new Error('MARKER-7f3a');
    };
    const failing = createApp(config, { increment: fail, observe: fail, request: fail });
    const counting = createApp(config, new MetricRegistry(neuronCatalogue, 0));
    for (const make of [
      () => request('/health'),
      () => request('/nope'),
      () => request(responder(FLEET)),
      () => request(responder(UNLISTED)),
      () => request(sessions(FLEET), { method: 'PUT' }),
      () => posting(sessions(FLEET), SIGNED_OBJECT, hello),
      () => posting(frames(FLEET), SESSION_FRAME, truncated),
    ]) {
      const expected = await snapshot(await app.request(make()));
      expect(await snapshot(await failing.request(make()))).toStrictEqual(expected);
      expect(await snapshot(await counting.request(make()))).toStrictEqual(expected);
    }
    expect(log.mock.calls).toStrictEqual([['neuron_metrics_sink_error', 'Error']]);
  });
});

describe("the edge's rate limits", () => {
  const config = parseConfig(JSON.stringify({ fleets: [{ id: FLEET }, { id: OTHER }] }));
  const ADDRESS = '192.0.2.10';
  const helloBody = object(vector.handshake.hello);
  const finish = object(vector.handshake.finish);

  /**
   * A limiter of `capacity` takes per key, 0 refusing every one, that never refills, keeping each
   * key it is asked for.
   */
  function spending(capacity: number) {
    const keys: string[] = [];
    const bucket =
      capacity > 0
        ? tokenBucket({ capacity, refillPerSecond: 1 / 86_400, maxKeys: 1_024, clock: () => 0 })
        : undefined;
    const limiter: RateLimiter = {
      take: async (key) => {
        keys.push(key);
        return bucket ? bucket.take(key) : false;
      },
    };
    return { keys, limiter };
  }

  /** An app with `limits`, the rest none, reading each request's address from x-client-address. */
  function limitedApp(limits: Partial<RateLimits>, sink?: MetricsSink) {
    return createApp(config, sink, {
      limits: { ...noLimits, ...limits },
      clientAddress: (c) => c.req.header('x-client-address'),
    });
  }
  const from = (
    address: string | null,
    path: string,
    init: { method?: string; body?: BodyInit; headers?: Record<string, string> } = {},
  ) =>
    new Request(`http://neuron.test${path}`, {
      ...init,
      ...(init.body instanceof ReadableStream ? { duplex: 'half' } : {}),
      headers: { ...init.headers, ...(address === null ? {} : { 'x-client-address': address }) },
    } as RequestInit);
  const helloFrom = (address: string | null, fleet = FLEET, body: BodyInit = helloBody) =>
    from(address, sessions(fleet), {
      method: 'POST',
      body,
      headers: { 'content-type': SIGNED_OBJECT },
    });

  /** A body that fails if it is ever read, and says whether it was. */
  function unreadableBody() {
    const state = { pulled: false };
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          state.pulled = true;
          controller.error(new Error('the body was read'));
        },
      },
      { highWaterMark: 0 },
    );
    return { state, stream };
  }

  async function expectRateLimited(res: Response) {
    expect(res.headers.get('retry-after')).toBe('10');
    await expectProblem(res, 429, 'rate_limited');
  }

  it('refuses an address past its allowance with 429 rate_limited and Retry-After', async () => {
    const app = limitedApp({ address: spending(2).limiter });
    for (let i = 0; i < 2; i++) {
      await expectProblem(
        await app.request(from(ADDRESS, responder(FLEET))),
        503,
        'fleet_link_down',
      );
    }
    await expectRateLimited(await app.request(from(ADDRESS, responder(FLEET))));
    await expectProblem(
      await app.request(from('192.0.2.11', responder(FLEET))),
      503,
      'fleet_link_down',
    );
  });

  it('refuses a spent address before the path, the fleet, the method, the type or the body', async () => {
    const app = limitedApp({ address: spending(1).limiter });
    await app.request(from(ADDRESS, '/nope'));
    const expected = await snapshot(await app.request(from(ADDRESS, responder(FLEET))));
    expect(expected.status).toBe(429);
    const { state, stream } = unreadableBody();
    for (const request of [
      from(ADDRESS, '/nope'),
      from(ADDRESS, '/v1/fleets'),
      from(ADDRESS, responder(UNLISTED)),
      from(ADDRESS, responder(FLEET.toUpperCase())),
      from(ADDRESS, sessions(FLEET), { method: 'PUT' }),
      from(ADDRESS, frames(FLEET), {
        method: 'POST',
        body: finish,
        headers: { 'content-type': 'text/plain' },
      }),
      from(ADDRESS, frames(FLEET), {
        method: 'POST',
        body: stream,
        headers: { 'content-type': SESSION_FRAME, 'content-length': String(2 ** 40) },
      }),
      helloFrom(ADDRESS, UNLISTED),
    ]) {
      expect(await snapshot(await app.request(request))).toStrictEqual(expected);
    }
    expect(state.pulled).toBe(false);
  });

  it('answers an unlisted fleet under the allowance exactly as an unknown path', async () => {
    const app = limitedApp({ address: spending(100).limiter });
    const expected = await snapshot(await app.request(from(ADDRESS, '/nope')));
    expect(expected.status).toBe(404);
    for (const path of [
      responder(UNLISTED),
      sessions(UNLISTED),
      frames(UNLISTED),
      `/v1/fleets/${FLEET}/nope`,
    ]) {
      expect(await snapshot(await app.request(from(ADDRESS, path)))).toStrictEqual(expected);
    }
  });

  it('answers an unlisted fleet past the allowance exactly as an unknown path past it', async () => {
    const app = limitedApp({ address: spending(1).limiter });
    await app.request(from(ADDRESS, responder(FLEET)));
    const expected = await snapshot(await app.request(from(ADDRESS, '/nope')));
    expect(expected.status).toBe(429);
    expect(await snapshot(await app.request(from(ADDRESS, responder(UNLISTED))))).toStrictEqual(
      expected,
    );
  });

  it('spends the allowance on an unknown path as on any other', async () => {
    const app = limitedApp({ address: spending(2).limiter });
    await expectProblem(await app.request(from(ADDRESS, '/nope')), 404, 'not_found');
    await expectProblem(await app.request(from(ADDRESS, responder(UNLISTED))), 404, 'not_found');
    await expectRateLimited(await app.request(from(ADDRESS, responder(FLEET))));
  });

  it('never limits the health check or the document, by any method', async () => {
    const { keys, limiter } = spending(0);
    const app = limitedApp({ address: limiter, addressSignIn: limiter, fleetSignIn: limiter });
    for (let i = 0; i < 50; i++) {
      expect((await app.request(from(ADDRESS, '/health'))).status).toBe(200);
      expect((await app.request(from(ADDRESS, '/openapi.json'))).status).toBe(200);
      expect((await app.request(from(ADDRESS, '/health', { method: 'POST' }))).status).toBe(405);
    }
    expect(keys).toStrictEqual([]);
    await expectRateLimited(await app.request(from(ADDRESS, '/health/')));
  });

  it('keys an address by its IPv4 address, or its IPv6 /64', async () => {
    const { keys, limiter } = spending(100);
    const app = limitedApp({ address: limiter });
    for (const address of [
      '192.0.2.10',
      '::ffff:192.0.2.10',
      '2001:db8:1:2::1',
      '2001:DB8:1:2:ffff::9',
    ]) {
      await app.request(from(address, responder(FLEET)));
    }
    expect(keys).toStrictEqual([
      '192.0.2.10',
      '192.0.2.10',
      '2001:db8:1:2::/64',
      '2001:db8:1:2::/64',
    ]);
  });

  it.each([
    ['no address', null],
    ['an address list', `${ADDRESS}, 198.51.100.7`],
    ['something that is not an address', 'unknown'],
  ])(
    'skips the address limits for a request with %s, but not the fleet limit',
    async (_, address) => {
      const fleet = spending(1);
      const app = limitedApp({
        address: spending(0).limiter,
        addressSignIn: spending(0).limiter,
        fleetSignIn: fleet.limiter,
      });
      for (let i = 0; i < 5; i++) {
        await expectProblem(
          await app.request(from(address, responder(FLEET))),
          503,
          'fleet_link_down',
        );
      }
      await expectProblem(await app.request(helloFrom(address)), 503, 'fleet_link_down');
      await expectRateLimited(await app.request(helloFrom(address)));
      expect(fleet.keys).toStrictEqual([FLEET, FLEET]);
    },
  );

  it.each([
    [
      'throws',
      () => {
        throw new TypeError(`MARKER-7f3a ${ADDRESS}`);
      },
    ],
    ['gives a number', () => 3221225985 as unknown as string],
    ['gives an object', () => ({ toString: () => ADDRESS }) as unknown as string],
  ])(
    'skips the address limits, counting a failed check, when the target %s',
    async (_, clientAddress) => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const address = spending(0);
      const records: unknown[] = [];
      const app = createApp(
        config,
        {
          increment: () => undefined,
          observe: () => undefined,
          request: ({ seconds: _, ...answered }) => records.push(answered),
        },
        {
          limits: { ...noLimits, address: address.limiter, addressSignIn: address.limiter },
          clientAddress,
        },
      );
      await expectProblem(await app.request(responder(FLEET)), 503, 'fleet_link_down');
      await expectProblem(
        await app.request(sessions(FLEET), {
          method: 'POST',
          body: helloBody,
          headers: { 'content-type': SIGNED_OBJECT },
        }),
        503,
        'fleet_link_down',
      );
      expect(address.keys).toStrictEqual([]);
      expect(records).toStrictEqual([
        {
          operation: 'responder',
          status: '503',
          reason: 'fleet_link_down',
          bodyBytes: 0,
          limitErrors: 1,
        },
        {
          operation: 'hello',
          status: '503',
          reason: 'fleet_link_down',
          bodyBytes: helloBody.length,
          limitErrors: 1,
        },
      ]);
      expect(log.mock.calls).toStrictEqual([]);
    },
  );

  it('counts no failed check when the target gives no address', async () => {
    const records: unknown[] = [];
    const app = createApp(
      config,
      {
        increment: () => undefined,
        observe: () => undefined,
        request: ({ seconds: _, ...answered }) => records.push(answered),
      },
      { limits: { ...noLimits, address: spending(0).limiter }, clientAddress: () => undefined },
    );
    await expectProblem(await app.request(responder(FLEET)), 503, 'fleet_link_down');
    expect(records).toStrictEqual([
      { operation: 'responder', status: '503', reason: 'fleet_link_down', bodyBytes: 0 },
    ]);
  });

  describe('for a hello', () => {
    it("refuses an address past its sign-in allowance, and leaves the fleet's alone", async () => {
      const fleet = spending(100);
      const app = limitedApp({ addressSignIn: spending(2).limiter, fleetSignIn: fleet.limiter });
      for (let i = 0; i < 2; i++) {
        await expectProblem(await app.request(helloFrom(ADDRESS)), 503, 'fleet_link_down');
      }
      await expectRateLimited(await app.request(helloFrom(ADDRESS)));
      await expectRateLimited(await app.request(helloFrom(ADDRESS, OTHER)));
      expect(fleet.keys).toStrictEqual([FLEET, FLEET]);
      await expectProblem(await app.request(helloFrom('192.0.2.11')), 503, 'fleet_link_down');
    });

    it('refuses a fleet past its sign-in allowance, whatever the address', async () => {
      const app = limitedApp({
        addressSignIn: spending(100).limiter,
        fleetSignIn: spending(2).limiter,
      });
      await expectProblem(await app.request(helloFrom('192.0.2.1')), 503, 'fleet_link_down');
      await expectProblem(await app.request(helloFrom('2001:db8::1')), 503, 'fleet_link_down');
      await expectRateLimited(await app.request(helloFrom('198.51.100.7')));
      await expectRateLimited(await app.request(helloFrom(null)));
      await expectProblem(await app.request(helloFrom('192.0.2.1', OTHER)), 403, 'wrong_fleet');
    });

    it.each([
      ['by address', { addressSignIn: spending(0).limiter }],
      ['by fleet', { fleetSignIn: spending(0).limiter }],
    ])('refuses a hello %s without reading its body', async (_, limits) => {
      const app = limitedApp(limits);
      const { state, stream } = unreadableBody();
      await expectRateLimited(await app.request(helloFrom(ADDRESS, FLEET, stream)));
      expect(state.pulled).toBe(false);
      const control = unreadableBody();
      const open = limitedApp({});
      await expectProblem(
        await open.request(helloFrom(ADDRESS, FLEET, control.stream)),
        400,
        'body_unreadable',
      );
      expect(control.state.pulled).toBe(true);
    });

    it('checks the method, the media type and the declared size before the sign-in limits', async () => {
      const { keys, limiter } = spending(0);
      const app = limitedApp({ addressSignIn: limiter, fleetSignIn: limiter });
      const hello = (headers: Record<string, string>) =>
        from(ADDRESS, sessions(FLEET), { method: 'POST', body: helloBody, headers });
      await expectProblem(
        await app.request(from(ADDRESS, sessions(FLEET), { method: 'PUT' })),
        405,
        'method_not_allowed',
      );
      await expectProblem(
        await app.request(hello({ 'content-type': 'text/plain' })),
        415,
        'unsupported_media_type',
      );
      await expectProblem(
        await app.request(
          hello({ 'content-type': SIGNED_OBJECT, 'content-length': String(MAXIMUM_HELLO + 1) }),
        ),
        413,
        'body_too_large',
      );
      await expectProblem(
        await app.request(hello({ 'content-type': SIGNED_OBJECT, 'content-length': 'abc' })),
        400,
        'body_unreadable',
      );
      expect(keys).toStrictEqual([]);
      await expectRateLimited(await app.request(hello({ 'content-type': SIGNED_OBJECT })));
    });

    it('spends the sign-in allowance on a hello it then refuses', async () => {
      const app = limitedApp({ addressSignIn: spending(1).limiter });
      const truncated = helloBody.subarray(0, 200);
      await expectProblem(
        await app.request(helloFrom(ADDRESS, FLEET, truncated)),
        400,
        'malformed',
      );
      await expectRateLimited(await app.request(helloFrom(ADDRESS)));
    });

    it('keys the sign-in limits by the address key and the fleet id alone', async () => {
      const address = spending(100);
      const fleet = spending(100);
      const app = limitedApp({ addressSignIn: address.limiter, fleetSignIn: fleet.limiter });
      await app.request(helloFrom('2001:db8:a:b:c:d:e:f'));
      await app.request(helloFrom('::ffff:198.51.100.7', OTHER));
      expect(address.keys).toStrictEqual(['2001:db8:a:b::/64', '198.51.100.7']);
      expect(fleet.keys).toStrictEqual([FLEET, OTHER]);
    });
  });

  it('takes no sign-in allowance for the responder or a frame', async () => {
    const { keys, limiter } = spending(0);
    const app = limitedApp({ addressSignIn: limiter, fleetSignIn: limiter });
    await expectProblem(await app.request(from(ADDRESS, responder(FLEET))), 503, 'fleet_link_down');
    const frame = from(ADDRESS, frames(FLEET), {
      method: 'POST',
      body: finish,
      headers: { 'content-type': SESSION_FRAME },
    });
    await expectProblem(await app.request(frame), 503, 'fleet_link_down');
    expect(keys).toStrictEqual([]);
  });

  describe('when a limiter fails', () => {
    const failing = (thrown: unknown): RateLimiter => ({ take: () => Promise.reject(thrown) });

    it('lets the request through, counts each failure, and logs the first by name alone', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const registry = new MetricRegistry(neuronCatalogue, 1_700_000_000);
      const records: unknown[] = [];
      const sink: MetricsSink = {
        increment: (family, labels, amount) => registry.increment(family, labels, amount),
        observe: (family, seconds, labels) => registry.observe(family, seconds, labels),
        request: ({ seconds: _, ...answered }) => records.push(answered),
      };
      const app = limitedApp(
        {
          address: failing(new TypeError(`MARKER-7f3a ${ADDRESS}`)),
          addressSignIn: failing(new Error(ADDRESS)),
          fleetSignIn: { take: async () => undefined as unknown as boolean },
        },
        sink,
      );
      await expectProblem(await app.request(helloFrom(ADDRESS)), 503, 'fleet_link_down');
      await expectProblem(
        await app.request(from(ADDRESS, responder(FLEET))),
        503,
        'fleet_link_down',
      );
      await expectProblem(await app.request(from(ADDRESS, '/nope')), 404, 'not_found');
      expect(log.mock.calls).toStrictEqual([['neuron_rate_limit_error', 'TypeError']]);
      const family = registry
        .snapshot(1_700_000_100)
        .families.find((f) => f.name === 'neuron_edge_limit_errors_total');
      expect(family?.samples).toStrictEqual([
        { labels: { operation: 'hello' }, value: 3 },
        { labels: { operation: 'not_found' }, value: 1 },
        { labels: { operation: 'responder' }, value: 1 },
      ]);
      expect(records).toStrictEqual([
        {
          operation: 'hello',
          status: '503',
          reason: 'fleet_link_down',
          bodyBytes: helloBody.length,
          limitErrors: 3,
        },
        {
          operation: 'responder',
          status: '503',
          reason: 'fleet_link_down',
          bodyBytes: 0,
          limitErrors: 1,
        },
        {
          operation: 'not_found',
          status: '404',
          reason: 'not_found',
          bodyBytes: 0,
          limitErrors: 1,
        },
      ]);
    });

    it('lets a hello through once its limiters have not answered in time, counting each', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const silent: RateLimiter = { take: () => new Promise<boolean>(() => undefined) };
      const records: unknown[] = [];
      const sink: MetricsSink = {
        increment: () => undefined,
        observe: () => undefined,
        request: ({ seconds: _, ...answered }) => records.push(answered),
      };
      const app = limitedApp({ address: silent, addressSignIn: silent, fleetSignIn: silent }, sink);
      const answer = app.request(helloFrom(ADDRESS));
      await vi.advanceTimersByTimeAsync(3 * RATE_LIMIT_TIMEOUT_MS);
      await expectProblem(await answer, 503, 'fleet_link_down');
      expect(records).toStrictEqual([
        {
          operation: 'hello',
          status: '503',
          reason: 'fleet_link_down',
          bodyBytes: helloBody.length,
          limitErrors: 3,
        },
      ]);
    });

    it('answers exactly as with no limits at all', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const broken = failing(new Error('down'));
      const app = limitedApp({ address: broken, addressSignIn: broken, fleetSignIn: broken });
      const open = limitedApp({});
      for (const make of [
        () => from(ADDRESS, responder(FLEET)),
        () => from(ADDRESS, responder(UNLISTED)),
        () => from(ADDRESS, sessions(FLEET), { method: 'PUT' }),
        () => helloFrom(ADDRESS),
        () => helloFrom(ADDRESS, OTHER),
      ]) {
        expect(await snapshot(await app.request(make()))).toStrictEqual(
          await snapshot(await open.request(make())),
        );
      }
    });
  });

  describe('metrics', () => {
    const recorded = (limits: Partial<RateLimits>) => {
      const samples: unknown[] = [];
      const sink: MetricsSink = {
        increment: (family, labels, amount = 1) =>
          samples.push(['increment', family.exportedName, labels, amount]),
        observe: (family, _, labels) => samples.push(['observe', family.exportedName, labels]),
      };
      return { app: limitedApp(limits, sink), samples };
    };

    it('counts a refusal by address as an unknown path, whatever path it names', async () => {
      const counted = async (request: Request) => {
        const { app, samples } = recorded({ address: spending(0).limiter });
        await app.request(request);
        return samples;
      };
      const expected = [
        ['increment', 'neuron_edge_requests_total', { operation: 'not_found', status: '429' }, 1],
        [
          'increment',
          'neuron_edge_rejects_total',
          { operation: 'not_found', reason: 'rate_limited' },
          1,
        ],
        ['observe', 'neuron_edge_request_seconds', { operation: 'not_found' }],
      ];
      for (const request of [
        from(ADDRESS, '/nope'),
        from(ADDRESS, responder(FLEET)),
        from(ADDRESS, responder(UNLISTED)),
        helloFrom(ADDRESS),
        helloFrom(ADDRESS, UNLISTED),
      ]) {
        expect(await counted(request)).toStrictEqual(expected);
      }
    });

    it('counts a refusal by sign-in limit as a hello, with no body read', async () => {
      const { app, samples } = recorded({ fleetSignIn: spending(0).limiter });
      await app.request(helloFrom(ADDRESS));
      expect(samples).toStrictEqual([
        ['increment', 'neuron_edge_requests_total', { operation: 'hello', status: '429' }, 1],
        [
          'increment',
          'neuron_edge_rejects_total',
          { operation: 'hello', reason: 'rate_limited' },
          1,
        ],
        ['observe', 'neuron_edge_request_seconds', { operation: 'hello' }],
      ]);
    });

    it('records no address, in any metric or log line, refused, failed or let through', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const registry = new MetricRegistry(neuronCatalogue, 1_700_000_000);
      const records: unknown[] = [];
      const sink: MetricsSink = {
        increment: (family, labels, amount) => registry.increment(family, labels, amount),
        observe: (family, seconds, labels) => registry.observe(family, seconds, labels),
        request: (answered) => records.push(answered),
      };
      const echoing = (allowed: boolean): RateLimiter => ({
        take: async (key) => {
          if (key.includes('203.0.113')) throw new TypeError(`MARKER ${key}`);
          return allowed;
        },
      });
      const apps = [
        limitedApp({ address: spending(1).limiter, addressSignIn: spending(1).limiter }, sink),
        limitedApp({ address: echoing(true), addressSignIn: echoing(false) }, sink),
      ];
      for (const app of apps) {
        for (const address of ['203.0.113.77', '2001:db8:7f3a:7f3a::77', '::ffff:203.0.113.77']) {
          await app.request(from(address, responder(FLEET)));
          await app.request(helloFrom(address));
          await app.request(from(address, '/nope'));
        }
      }
      const snapshot = registry.snapshot(1_700_000_100);
      expect(snapshot.families.map((f) => f.name)).not.toContain(
        'neuron_metrics_series_dropped_total',
      );
      const written = [
        encodePrometheusText(snapshot),
        encodeJsonMetrics(snapshot),
        JSON.stringify(records),
        JSON.stringify(log.mock.calls),
      ];
      for (const text of written) {
        for (const sent of ['203.0.113', '2001:db8', '7f3a', 'MARKER', '/64']) {
          expect(text).not.toContain(sent);
        }
      }
      expect(JSON.stringify(records)).toContain('rate_limited');
      expect(log.mock.calls).toStrictEqual([['neuron_rate_limit_error', 'TypeError']]);
    });
  });
});

describe('GET /v1/operator/status', () => {
  const STATUS = '/v1/operator/status';
  /** A throwaway token, its marker searched for in everything the edge gives out. */
  const TOKEN = 'MARKER7f3aOperatorToken'.padEnd(48, '_-x0');
  const config = parseConfig(JSON.stringify({ fleets: [{ id: FLEET }, { id: OTHER }] }));
  const operator = (fields: Partial<OperatorOptions> = {}): OperatorOptions => ({
    token: TOKEN,
    limits: allBound,
    metrics: 'bound',
    ...fields,
  });
  const operatorApp = (fields?: Partial<OperatorOptions>, sink?: MetricsSink) =>
    createApp(config, sink, { operator: operator(fields) });
  const served = operatorApp();
  const asOperator = (headers: Record<string, string> = {}) => ({
    headers: { authorization: `Bearer ${TOKEN}`, ...headers },
  });

  /** What an unknown path answers by `method`, from an app with no operator token at all. */
  const unknownPath = async (method = 'GET') => snapshot(await app.request('/nope', { method }));

  it('answers the token with the status, uncached', async () => {
    const res = await served.request(STATUS, asOperator());
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toStrictEqual({
      neuron: { version: core.version },
      engine: { commit: pin.commit },
      fleets: [
        { id: FLEET, link: 'down' },
        { id: OTHER, link: 'down' },
      ],
      limits: { address: 'bound', addressSignIn: 'bound', fleetSignIn: 'bound' },
      metrics: 'bound',
    });
  });

  it('says which limits and which sink the deployment binds', async () => {
    const res = await operatorApp({
      limits: { address: 'unbound', addressSignIn: 'bound', fleetSignIn: 'unbound' },
      metrics: 'unbound',
    }).request(STATUS, asOperator());
    expect(await res.json()).toMatchObject({
      limits: { address: 'unbound', addressSignIn: 'bound', fleetSignIn: 'unbound' },
      metrics: 'unbound',
    });
  });

  it('serves the body operatorStatusBody gives, for a target to serve elsewhere', async () => {
    const bindings = {
      limits: { address: 'bound', addressSignIn: 'unbound', fleetSignIn: 'bound' },
      metrics: 'unbound',
    } as const;
    const res = await operatorApp(bindings).request(STATUS, asOperator());
    expect(await res.json()).toStrictEqual(operatorStatusBody(config, bindings));
  });

  it('lists no fleet with an empty allowlist', async () => {
    const empty = createApp(parseConfig('{"fleets":[]}'), undefined, { operator: operator() });
    expect(await (await empty.request(STATUS, asOperator())).json()).toMatchObject({ fleets: [] });
  });

  it.each([
    ['no operator status at all', createApp(config)],
    ['no token', createApp(config, undefined, { operator: operator({ token: undefined }) })],
  ])('answers the token, with %s, exactly as an unknown path', async (_, unconfigured) => {
    for (const method of ['GET', 'HEAD', 'POST']) {
      const res = await unconfigured.request(STATUS, { method, ...asOperator() });
      expect(await snapshot(res)).toStrictEqual(await unknownPath(method));
    }
  });

  it('hashes exactly once for every request to its path, answered or refused', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const apps = {
      served,
      'no operator status': createApp(config),
      'no token': createApp(config, undefined, { operator: operator({ token: undefined }) }),
      'an invalid token': createApp(config, undefined, { operator: operator({ token: 'short' }) }),
    };
    for (const [name, each] of Object.entries(apps)) {
      for (const [method, headers] of [
        ['GET', asOperator().headers],
        ['HEAD', asOperator().headers],
        ['GET', {}],
        ['GET', { authorization: 'Bearer ' }],
        ['GET', { authorization: `Basic ${TOKEN}` }],
        ['GET', { authorization: `Bearer ${'A'.repeat(10 * 1024)}` }],
        ['GET', { authorization: `Bearer ${'B'.repeat(48)}` }],
        ['POST', asOperator().headers],
        ['PUT', {}],
        ['OPTIONS', asOperator().headers],
      ] as const) {
        const digest = vi.spyOn(globalThis.crypto.subtle, 'digest');
        const res = await each.request(STATUS, { method, headers });
        const answered =
          name === 'served' &&
          method !== 'POST' &&
          method !== 'PUT' &&
          method !== 'OPTIONS' &&
          'authorization' in headers &&
          headers.authorization === `Bearer ${TOKEN}`;
        expect([name, method, res.status]).toStrictEqual([name, method, answered ? 200 : 404]);
        expect(digest).toHaveBeenCalledTimes(1);
        digest.mockRestore();
      }
    }
  });

  describe('with an invalid token', () => {
    /** Throwaway invalid tokens, each carrying the marker where it can. */
    const invalid = [
      ['a short token', 'short'],
      ['a short token with the marker', 'MARKER7f3a'],
      ['the empty string', ''],
      ['63 hex digits', 'abcdef0123456789'.repeat(4).slice(1).replace('abcdef', '7f3aaa')],
      ['a space within the token', `${TOKEN.slice(0, 20)} ${TOKEN.slice(20)}`],
      ['a trailing newline', `${TOKEN}\n`],
      ['513 characters', `MARKER7f3a${'A'.repeat(503)}`],
      ['a value that is not text', 42 as never],
    ] as const;
    const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);

    it.each(invalid)(
      'starts with %s, answering /health and the relay as without one',
      async (_, token) => {
        quiet();
        const ignored = createApp(config, undefined, { operator: operator({ token }) });
        const none = createApp(config, undefined, { operator: operator({ token: undefined }) });
        expect((await ignored.request('/health')).status).toBe(200);
        for (const path of [responder(FLEET), responder(UNLISTED), '/openapi.json']) {
          expect(await snapshot(await ignored.request(path))).toStrictEqual(
            await snapshot(await none.request(path)),
          );
        }
        const helloAt = (each: typeof app) =>
          each.request(sessions(FLEET), {
            method: 'POST',
            body: object('hello'),
            headers: { 'content-type': SIGNED_OBJECT },
          });
        expect(await snapshot(await helloAt(ignored))).toStrictEqual(
          await snapshot(await helloAt(none)),
        );
      },
    );

    it.each(invalid)(
      'answers the status, with %s, exactly as an unknown path, its own value as the token included',
      async (_, token) => {
        quiet();
        const ignored = createApp(config, undefined, { operator: operator({ token }) });
        for (const method of ['GET', 'HEAD', 'POST']) {
          for (const headers of [
            {},
            { authorization: `Bearer ${String(token)}` },
            { authorization: `Bearer ${String(token).trim()}` },
            asOperator().headers,
          ]) {
            const res = await ignored.request(STATUS, { method, headers });
            expect(await snapshot(res)).toStrictEqual(await unknownPath(method));
          }
        }
      },
    );

    it('logs the setting once for each edge built, never the value, nor anything a request sent', async () => {
      const log = quiet();
      const ignored = createApp(config, undefined, { operator: operator({ token: 'MARKER7f3a' }) });
      expect(log.mock.calls).toStrictEqual([['neuron_config_error', 'operator_token']]);
      for (const path of ['/health', STATUS, '/nope', responder(FLEET)]) {
        await ignored.request(path, asOperator());
      }
      expect(log).toHaveBeenCalledTimes(1);
      createApp(config, undefined, { operator: operator({ token: 'MARKER7f3a' }) });
      expect(log.mock.calls).toStrictEqual([
        ['neuron_config_error', 'operator_token'],
        ['neuron_config_error', 'operator_token'],
      ]);
      expect(JSON.stringify(log.mock.calls)).not.toMatch(/MARKER|7f3a/);
    });

    it('logs nothing with a valid token, with no token, or with no operator status', () => {
      const log = quiet();
      operatorApp();
      operatorApp({ token: undefined });
      createApp(config);
      expect(log).not.toHaveBeenCalled();
    });

    describe('metrics', () => {
      const recordedWith = (token: string | undefined) => {
        const samples: [string, unknown, number][] = [];
        const records: AnsweredRequest[] = [];
        const sink: MetricsSink = {
          increment: (family, labels, amount = 1) =>
            samples.push([family.exportedName, labels, amount]),
          observe: () => undefined,
          request: (answered) => records.push(answered),
        };
        const limiter = tokenBucket({
          capacity: 1,
          refillPerSecond: 1 / 86_400,
          maxKeys: 16,
          clock: () => 0,
        });
        const counted = createApp(config, sink, {
          limits: { ...noLimits, address: { take: async (key) => limiter.take(key) } },
          clientAddress: (c) => c.req.header('x-client-address'),
          operator: operator({ token }),
        });
        return { app: counted, samples, records };
      };
      /** One request to every kind of path, the last refused by its address's limit. */
      const everyPath = async (each: typeof app) => {
        const statuses = [];
        for (const [path, init] of [
          ['/health', {}],
          ['/openapi.json', {}],
          [responder(FLEET), {}],
          [responder(UNLISTED), {}],
          [
            sessions(FLEET),
            {
              method: 'POST',
              body: object('hello'),
              headers: { 'content-type': SIGNED_OBJECT },
            },
          ],
          [frames(FLEET), { method: 'PUT' }],
          [STATUS, asOperator()],
          ['/nope', {}],
          [STATUS, { headers: { 'x-client-address': '192.0.2.10' } }],
          ['/nope', { headers: { 'x-client-address': '192.0.2.10' } }],
        ] as const) {
          statuses.push((await each.request(path, init as RequestInit)).status);
        }
        return statuses;
      };
      const configErrors = (samples: [string, unknown, number][]) =>
        samples.filter(([name]) => name === 'neuron_edge_config_errors_total');

      it('counts every request it answers, on every path, once, by its setting', async () => {
        quiet();
        const { app: counted, samples, records } = recordedWith('MARKER7f3a');
        const statuses = await everyPath(counted);
        expect(statuses).toStrictEqual([200, 200, 503, 404, 503, 405, 404, 404, 404, 429]);
        expect(configErrors(samples)).toStrictEqual(
          statuses.map(() => ['neuron_edge_config_errors_total', { setting: 'operator_token' }, 1]),
        );
        expect(records).toHaveLength(statuses.length);
        for (const record of records) {
          expect(record.configErrors).toStrictEqual(['operator_token']);
        }
        const written = JSON.stringify([samples, records]);
        expect(written).not.toMatch(/MARKER|7f3a/);
      });

      it.each([
        ['a valid token', TOKEN],
        ['no token', undefined],
      ])('counts nothing with %s', async (_, token) => {
        const { app: counted, samples, records } = recordedWith(token);
        await everyPath(counted);
        expect(configErrors(samples)).toStrictEqual([]);
        expect(records.length).toBeGreaterThan(0);
        for (const record of records) expect(record).not.toHaveProperty('configErrors');
      });

      it('keeps the count in a registry, the token in no sample', async () => {
        quiet();
        const registry = new MetricRegistry(neuronCatalogue, 1_700_000_000);
        const counted = createApp(
          config,
          {
            increment: (family, labels, amount) => registry.increment(family, labels, amount),
            observe: (family, seconds, labels) => registry.observe(family, seconds, labels),
          },
          { operator: operator({ token: 'MARKER7f3a' }) },
        );
        await counted.request('/health');
        await counted.request(STATUS, { headers: { authorization: 'Bearer MARKER7f3a' } });
        const text = encodePrometheusText(registry.snapshot(1_700_000_100));
        expect(text).toContain('neuron_edge_config_errors_total{setting="operator_token"} 2');
        expect(text).not.toMatch(/MARKER|7f3a/);
      });
    });
  });

  describe('behind the address limit', () => {
    const limited = () => {
      const bucket = tokenBucket({
        capacity: 1,
        refillPerSecond: 1 / 86_400,
        maxKeys: 16,
        clock: () => 0,
      });
      return createApp(config, undefined, {
        limits: { ...noLimits, address: { take: async (key) => bucket.take(key) } },
        clientAddress: (c) => c.req.header('x-client-address'),
        operator: operator(),
      });
    };
    const from = (headers: Record<string, string> = {}) => ({
      headers: { 'x-client-address': '192.0.2.10', ...headers },
    });

    it('is refused 429 once the address is spent, as every other path is, even with the token', async () => {
      const app = limited();
      expect((await app.request(STATUS, from(asOperator().headers))).status).toBe(200);
      const expected = await snapshot(await app.request('/nope', from()));
      expect(expected.status).toBe(429);
      expect(await snapshot(await app.request(STATUS, from(asOperator().headers)))).toStrictEqual(
        expected,
      );
      expect(await snapshot(await app.request(STATUS, from()))).toStrictEqual(expected);
    });

    it('spends the allowance on a wrong token as on any unknown path', async () => {
      const app = limited();
      const res = await app.request(STATUS, from({ authorization: `Bearer ${'B'.repeat(48)}` }));
      expect(res.status).toBe(404);
      expect((await app.request(STATUS, from(asOperator().headers))).status).toBe(429);
    });
  });

  describe('metrics', () => {
    const recorded = () => {
      const samples: unknown[] = [];
      const records: unknown[] = [];
      const sink: MetricsSink = {
        increment: (family, labels, amount = 1) =>
          samples.push(['increment', family.exportedName, labels, amount]),
        observe: (family, _, labels) => samples.push(['observe', family.exportedName, labels]),
        request: ({ seconds: _, ...answered }) => records.push(answered),
      };
      return { app: operatorApp({}, sink), samples, records };
    };

    it('counts an answer to the token as operator_status', async () => {
      const { app, samples, records } = recorded();
      await app.request(STATUS, asOperator());
      expect(samples).toStrictEqual([
        [
          'increment',
          'neuron_edge_requests_total',
          { operation: 'operator_status', status: '200' },
          1,
        ],
        ['observe', 'neuron_edge_request_seconds', { operation: 'operator_status' }],
      ]);
      expect(records).toStrictEqual([
        { operation: 'operator_status', status: '200', bodyBytes: 0 },
      ]);
    });

    it('counts every other request to its path exactly as an unknown path', async () => {
      const counted = async (path: string, init?: RequestInit) => {
        const { app, samples, records } = recorded();
        await app.request(path, init);
        return { samples, records };
      };
      for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'OPTIONS']) {
        const expected = await counted('/nope', { method });
        expect(expected.records).toStrictEqual([
          { operation: 'not_found', status: '404', reason: 'not_found', bodyBytes: 0 },
        ]);
        for (const headers of [
          {},
          { authorization: 'Bearer ' },
          { authorization: `Bearer ${'B'.repeat(48)}` },
          { authorization: `Bearer ${'A'.repeat(10 * 1024)}` },
          ...(method === 'GET' || method === 'HEAD' ? [] : [asOperator().headers]),
        ]) {
          expect(await counted(STATUS, { method, headers })).toStrictEqual(expected);
        }
      }
    });

    it('puts the token in no answer, metric or log line', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const registry = new MetricRegistry(neuronCatalogue, 1_700_000_000);
      const records: unknown[] = [];
      const sink: MetricsSink = {
        increment: (family, labels, amount) => registry.increment(family, labels, amount),
        observe: (family, seconds, labels) => registry.observe(family, seconds, labels),
        request: (answered) => records.push(answered),
      };
      const app = operatorApp({}, sink);
      const answers: string[] = [];
      for (const [method, headers] of [
        ['GET', asOperator().headers],
        ['HEAD', asOperator().headers],
        ['POST', asOperator().headers],
        ['GET', { authorization: `Bearer ${TOKEN.slice(0, -1)}` }],
        ['GET', { authorization: `Basic ${TOKEN}` }],
        ['GET', { cookie: TOKEN }],
      ] as const) {
        const res = await app.request(`${STATUS}?MARKER7f3a`, { method, headers });
        answers.push(String(res.status), JSON.stringify(headerList(res)), await res.text());
      }
      const snapshot = registry.snapshot(1_700_000_100);
      const written = [
        ...answers,
        encodePrometheusText(snapshot),
        encodeJsonMetrics(snapshot),
        JSON.stringify(records),
        JSON.stringify([log.mock.calls, info.mock.calls, warn.mock.calls]),
      ];
      for (const text of written) {
        expect(text).not.toContain('MARKER');
        expect(text).not.toContain('7f3a');
      }
      expect(answers).toContain('200');
      expect(log.mock.calls).toStrictEqual([]);
    });
  });
});
