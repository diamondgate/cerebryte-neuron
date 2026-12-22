// The Analytics Engine sink, inside workerd: what each sample writes, and that nothing a request
// sent is ever written.
import {
  createApp,
  discardMetrics,
  type MetricFamily,
  neuronCatalogue,
  parseConfig,
} from '@cerebryte-neuron/core';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import vector from '../../../spec/engine/session.json' with { type: 'json' };
import { analyticsEngineSink } from '../src/metrics.js';

const FLEET = vector.fleet_id.toLowerCase();
const UNLISTED = '9d3f2a10-7b4c-4e8d-a1f2-6c5b4a3d2e1f';
const SIGNED_OBJECT = 'application/vnd.cerebryte.signed-object';
const [requests, rejects, seconds, bytes] = neuronCatalogue;

/** A dataset that keeps what is written to it. */
function dataset() {
  const points: AnalyticsEngineDataPoint[] = [];
  return {
    points,
    writeDataPoint: (point?: AnalyticsEngineDataPoint) => point && points.push(point),
  };
}

/** Each data point with a duration's seconds, which vary, as `seconds`. */
const timeless = (points: AnalyticsEngineDataPoint[]) =>
  points.map((point) =>
    point.indexes?.[0] === seconds.exportedName ? { ...point, doubles: ['seconds'] } : point,
  );

describe('analyticsEngineSink', () => {
  it('records nothing when the deployment binds no dataset', () => {
    expect(analyticsEngineSink(undefined)).toBe(discardMetrics);
  });

  it('is bound to the NEURON_METRICS dataset', () => {
    expect(typeof env.NEURON_METRICS.writeDataPoint).toBe('function');
  });

  it('writes a sample as its family, its label values in order, and its value', () => {
    const { points, writeDataPoint } = dataset();
    const sink = analyticsEngineSink({ writeDataPoint });
    sink.increment(requests, { operation: 'hello', status: '503' });
    sink.increment(rejects, { reason: 'wrong_fleet', operation: 'hello' });
    sink.increment(bytes, { operation: 'frame' }, 4096);
    sink.observe(seconds, 0.25, { operation: 'responder' });
    expect(points).toStrictEqual([
      { indexes: ['neuron_edge_requests_total'], blobs: ['hello', '503'], doubles: [1] },
      { indexes: ['neuron_edge_rejects_total'], blobs: ['hello', 'wrong_fleet'], doubles: [1] },
      { indexes: ['neuron_edge_body_bytes_total'], blobs: ['frame'], doubles: [4096] },
      { indexes: ['neuron_edge_request_seconds'], blobs: ['responder'], doubles: [0.25] },
    ]);
  });

  it('writes nothing for a sample that does not fit its family', () => {
    const { points, writeDataPoint } = dataset();
    const sink = analyticsEngineSink({ writeDataPoint });
    const anyLabels = (labels: Record<string, string>) => labels as never;
    sink.increment(requests, anyLabels({ operation: FLEET, status: '503' }));
    sink.increment(requests, anyLabels({ operation: 'hello' }));
    sink.increment(requests, anyLabels({ operation: 'hello', status: '503', path: '/v1' }));
    sink.increment(rejects, anyLabels({ operation: 'hello', reason: 'MARKER' }));
    sink.increment(bytes, { operation: 'frame' }, -1);
    sink.increment(bytes, { operation: 'frame' }, 0.5);
    sink.observe(seconds, NaN, { operation: 'frame' });
    sink.observe(seconds, -1, { operation: 'frame' });
    sink.observe(requests as MetricFamily as typeof seconds, 1, { operation: 'frame' });
    sink.increment({ ...requests }, { operation: 'hello', status: '503' });
    expect(points).toStrictEqual([]);
  });

  it('fits every family of the catalogue within what a data point takes', () => {
    for (const family of neuronCatalogue) {
      expect(new TextEncoder().encode(family.exportedName).length).toBeLessThanOrEqual(96);
      expect(family.labels.length).toBeLessThanOrEqual(20);
      const longest = family.labels.map((label) =>
        label.values instanceof Set ? Math.max(...[...label.values].map((v) => v.length)) : 0,
      );
      expect(longest.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(16 * 1024);
    }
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

    it('writes a fleet it does not serve exactly as an unknown path', async () => {
      const expected = timeless(await written(at('/nope')));
      expect(expected.map((p) => p.indexes?.[0])).toStrictEqual([
        'neuron_edge_requests_total',
        'neuron_edge_rejects_total',
        'neuron_edge_request_seconds',
      ]);
      for (const path of [
        `/v1/fleets/${UNLISTED}/sessions/responder`,
        `/v1/fleets/${FLEET.toUpperCase()}/sessions/responder`,
        `/v1/fleets/${FLEET}/nope`,
      ]) {
        expect(timeless(await written(at(path)))).toStrictEqual(expected);
      }
      const hello = at(`/v1/fleets/${UNLISTED}/sessions`, {
        method: 'POST',
        body: 'MARKER-7f3a',
        headers: { 'content-type': SIGNED_OBJECT },
      });
      expect(timeless(await written(hello))).toStrictEqual(expected);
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
        expect(points.length).toBeGreaterThan(0);
        const text = JSON.stringify(points);
        for (const sent of [FLEET, UNLISTED, 'MARKER', '/v1', 'neuron.test']) {
          expect(text).not.toContain(sent);
        }
      }
    });
  });
});
