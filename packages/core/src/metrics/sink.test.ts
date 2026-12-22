import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineFamily } from './family.js';
import { discardMetrics, guardedSink, type MetricsSink } from './sink.js';

const requests = defineFamily('requests_total', 'counter', 'Requests.');
const seconds = defineFamily('request_seconds', 'summary', 'Requests.', { unit: 'seconds' });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('discardMetrics', () => {
  it('keeps nothing and never fails', () => {
    expect(() => {
      discardMetrics.increment(requests, {});
      discardMetrics.observe(seconds, 1, {});
    }).not.toThrow();
  });
});

describe('guardedSink', () => {
  it('passes every sample on as given', () => {
    const sink = { increment: vi.fn(), observe: vi.fn() } satisfies MetricsSink;
    const guarded = guardedSink(sink);
    guarded.increment(requests, {});
    guarded.increment(requests, {}, 3);
    guarded.observe(seconds, 0.5, {});
    expect(sink.increment.mock.calls).toStrictEqual([
      [requests, {}, undefined],
      [requests, {}, 3],
    ]);
    expect(sink.observe.mock.calls).toStrictEqual([[seconds, 0.5, {}]]);
  });

  it('drops a sample whose sink throws, logging the first failure by its name alone', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fail = () => {
      throw new TypeError('MARKER-7f3a in the message');
    };
    const guarded = guardedSink({ increment: fail, observe: fail });
    expect(() => {
      guarded.increment(requests, {});
      guarded.observe(seconds, 1, {});
      guarded.increment(requests, {});
    }).not.toThrow();
    expect(log.mock.calls).toStrictEqual([['neuron_metrics_sink_error', 'TypeError']]);
  });

  it('drops a sample whose sink throws something other than an Error', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const guarded = guardedSink({
      increment: () => {
        throw 'MARKER-7f3a';
      },
      observe: () => undefined,
    });
    expect(() => guarded.increment(requests, {})).not.toThrow();
    expect(log.mock.calls).toStrictEqual([['neuron_metrics_sink_error', 'string']]);
  });
});
