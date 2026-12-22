// The Analytics Engine sink, inside workerd: one data point per answered request, what it holds,
// and that nothing a request sent is ever written.
import {
  type AnsweredRequest,
  createApp,
  discardMetrics,
  edgeInternalErrorsTotal,
  edgeRequestsTotal,
  edgeRequestSeconds,
  neuronCatalogue,
  parseConfig,
} from '@cerebryte-neuron/core';
import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import vector from '../../../spec/engine/session.json' with { type: 'json' };
import { analyticsEngineSink } from '../src/metrics.js';

const FLEET = vector.fleet_id.toLowerCase();
const UNLISTED = '9d3f2a10-7b4c-4e8d-a1f2-6c5b4a3d2e1f';
const SIGNED_OBJECT = 'application/vnd.cerebryte.signed-object';
const SESSION_FRAME = 'application/vnd.cerebryte.session-frame';

/** A dataset that keeps what is written to it. */
function dataset() {
  const points: AnalyticsEngineDataPoint[] = [];
  return {
    points,
    writeDataPoint: (point?: AnalyticsEngineDataPoint) => point && points.push(point),
  };
}

/** Each point with its seconds, which vary, as `seconds`. */
const timeless = (points: AnalyticsEngineDataPoint[]) =>
  points.map(({ doubles = [], ...point }) => ({
    ...point,
    doubles: [doubles[0], 'seconds', doubles[2]],
  }));

const answered = (fields: Partial<AnsweredRequest> = {}): AnsweredRequest => ({
  operation: 'hello',
  status: '503',
  reason: 'fleet_link_down',
  seconds: 0.25,
  bodyBytes: 4096,
  ...fields,
});

/** Every value a label named `name` may take, in any family of the catalogue. */
const values = (name: string) =>
  neuronCatalogue.flatMap((family) =>
    family.labels.flatMap((label) =>
      label.name === name && label.values instanceof Set ? [...label.values] : [],
    ),
  );

afterEach(() => {
  vi.restoreAllMocks();
});

describe('analyticsEngineSink', () => {
  it('records nothing when the deployment binds no dataset', () => {
    expect(analyticsEngineSink(undefined)).toBe(discardMetrics);
  });

  it('is bound to the NEURON_METRICS dataset', () => {
    expect(typeof env.NEURON_METRICS.writeDataPoint).toBe('function');
  });

  it('writes a request as its operation, status, reason and error, and its count, seconds and bytes', () => {
    const { points, writeDataPoint } = dataset();
    const sink = analyticsEngineSink({ writeDataPoint });
    sink.request?.(answered());
    sink.request?.({ operation: 'health', status: '200', seconds: 0, bodyBytes: 0 });
    sink.request?.(answered({ status: '500', reason: 'internal_error', error: 'DOMException' }));
    expect(points).toStrictEqual([
      {
        indexes: ['hello'],
        blobs: ['hello', '503', 'fleet_link_down', ''],
        doubles: [1, 0.25, 4096],
      },
      { indexes: ['health'], blobs: ['health', '200', '', ''], doubles: [1, 0, 0] },
      {
        indexes: ['hello'],
        blobs: ['hello', '500', 'internal_error', 'DOMException'],
        doubles: [1, 0.25, 4096],
      },
    ]);
  });

  it('writes no sample recorded on its own', () => {
    const { points, writeDataPoint } = dataset();
    const sink = analyticsEngineSink({ writeDataPoint });
    sink.increment(edgeRequestsTotal, { operation: 'hello', status: '503' });
    sink.observe(edgeRequestSeconds, 1, { operation: 'hello' });
    sink.increment(edgeInternalErrorsTotal, { operation: 'hello', error: 'TypeError' });
    expect(points).toStrictEqual([]);
  });

  it.each([
    ['a fleet id as its operation', { operation: FLEET as 'hello' }],
    ['a status it does not answer', { status: '418' }],
    ['a status that is not one', { status: 'MARKER-7f3a' }],
    ['a reason it does not have', { reason: 'MARKER-7f3a' as 'not_found' }],
    ['an error it does not have', { error: 'MARKER7f3a' as 'other' }],
    ['an error named by the value thrown', { error: 'MarkerError' as 'other' }],
    ['seconds that are not finite', { seconds: NaN }],
    ['negative seconds', { seconds: -1 }],
    ['negative bytes', { bodyBytes: -1 }],
    ['a fraction of a byte', { bodyBytes: 0.5 }],
  ])('writes nothing for a request with %s', (_, fields) => {
    const { points, writeDataPoint } = dataset();
    analyticsEngineSink({ writeDataPoint }).request?.(answered(fields));
    expect(points).toStrictEqual([]);
  });

  it('writes no field a record carries beyond its own', () => {
    const { points, writeDataPoint } = dataset();
    const record = { ...answered(), fleet: FLEET, path: '/v1/MARKER-7f3a' };
    analyticsEngineSink({ writeDataPoint }).request?.(record);
    expect(JSON.stringify(points)).not.toMatch(new RegExp(`${FLEET}|MARKER`));
  });

  it('fits every point within what a data point takes', () => {
    const longest = (name: string) => Math.max(...values(name).map((v) => v.length));
    const operations = values('operation');
    expect(Math.max(...operations.map((o) => new TextEncoder().encode(o).length))).toBeLessThan(96);
    // Four blobs and three doubles of twenty each; every label value is ASCII.
    expect(
      longest('operation') + longest('status') + longest('reason') + longest('error'),
    ).toBeLessThan(16 * 1024);
  });

  describe('behind the edge', () => {
    const config = parseConfig(JSON.stringify({ fleets: [{ id: FLEET }] }));
    const written = async (request: () => Request) => {
      const { points, writeDataPoint } = dataset();
      await createApp(config, analyticsEngineSink({ writeDataPoint })).request(request());
      return points;
    };
    const at = (path: string, init?: RequestInit) => () =>
      new Request(`https://neuron.test${path}`, init);
    const posting = (path: string, type: string, body: BodyInit) =>
      at(path, { method: 'POST', body, headers: { 'content-type': type } });
    const hello = Uint8Array.from(atob(vector.objects.hello), (c) => c.charCodeAt(0));

    it.each([
      ['health', at('/health'), ['health', '200', '', ''], 0],
      ['the document', at('/openapi.json'), ['openapi', '200', '', ''], 0],
      [
        'the responder',
        at(`/v1/fleets/${FLEET}/sessions/responder`),
        ['responder', '503', 'fleet_link_down', ''],
        0,
      ],
      [
        'a hello',
        posting(`/v1/fleets/${FLEET}/sessions`, SIGNED_OBJECT, hello),
        ['hello', '503', 'fleet_link_down', ''],
        hello.length,
      ],
      [
        'a frame that is not one',
        posting(`/v1/fleets/${FLEET}/sessions/frames`, SESSION_FRAME, 'MARKER-7f3a'),
        ['frame', '400', 'malformed_frame', ''],
        11,
      ],
      [
        'another method',
        at(`/v1/fleets/${FLEET}/sessions`, { method: 'PUT' }),
        ['hello', '405', 'method_not_allowed', ''],
        0,
      ],
      ['an unknown path', at('/nope'), ['not_found', '404', 'not_found', ''], 0],
    ])('writes exactly one point for %s', async (_, request, blobs, bodyBytes) => {
      const points = await written(request);
      expect(points).toHaveLength(1);
      const [point] = timeless(points);
      expect(point).toStrictEqual({
        indexes: [blobs[0]],
        blobs,
        doubles: [1, 'seconds', bodyBytes],
      });
      expect(points[0]?.doubles?.[1]).toBeGreaterThanOrEqual(0);
    });

    class MarkerError extends Error {
      override name = 'MarkerError';
    }
    it.each([
      ['a TypeError', new TypeError('MARKER-7f3a'), 'TypeError'],
      ['an unnamed DOMException', new DOMException('MARKER-7f3a'), 'DOMException'],
      ['an AbortError', new DOMException('MARKER-7f3a', 'AbortError'), 'DOMException'],
      ['an error that names itself', new MarkerError('MARKER-7f3a'), 'other'],
    ])('writes a failure of the edge itself, %s, by its class', async (_, thrown, error) => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      class Unreadable extends Request {
        override get body(): never {
          throw thrown;
        }
      }
      const points = await written(
        () =>
          new Unreadable(`https://neuron.test/v1/fleets/${FLEET}/sessions/frames`, {
            method: 'POST',
            headers: { 'content-type': SESSION_FRAME },
          }),
      );
      expect(timeless(points)).toStrictEqual([
        {
          indexes: ['frame'],
          blobs: ['frame', '500', 'internal_error', error],
          doubles: [1, 'seconds', 0],
        },
      ]);
      expect(JSON.stringify(points)).not.toContain('MARKER');
      expect(JSON.stringify(log.mock.calls)).not.toContain('MARKER');
    });

    it('writes a fleet it does not serve exactly as an unknown path', async () => {
      const expected = timeless(await written(at('/nope')));
      for (const path of [
        `/v1/fleets/${UNLISTED}/sessions/responder`,
        `/v1/fleets/${FLEET.toUpperCase()}/sessions/responder`,
        `/v1/fleets/${FLEET}/nope`,
      ]) {
        expect(timeless(await written(at(path)))).toStrictEqual(expected);
      }
      const unlisted = posting(`/v1/fleets/${UNLISTED}/sessions`, SIGNED_OBJECT, 'MARKER-7f3a');
      expect(timeless(await written(unlisted))).toStrictEqual(expected);
    });

    it('writes nothing a request sent', async () => {
      for (const path of [
        `/v1/fleets/${FLEET}/sessions?MARKER-7f3a`,
        `/v1/fleets/${UNLISTED}/sessions?MARKER-7f3a`,
        '/MARKER-7f3a',
      ]) {
        const points = await written(
          at(path, {
            method: 'POST',
            body: 'MARKER-7f3a',
            headers: { 'content-type': SIGNED_OBJECT, 'x-marker': 'MARKER-7f3a' },
          }),
        );
        expect(points).toHaveLength(1);
        const text = JSON.stringify(points);
        for (const sent of [FLEET, UNLISTED, 'MARKER', '/v1', 'neuron.test']) {
          expect(text).not.toContain(sent);
        }
      }
    });
  });
});
