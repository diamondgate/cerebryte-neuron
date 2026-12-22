// The engine's registry tests (Tests/CerebryteMetricsTests/MetricRegistryTests.swift), where they
// apply: Neuron has no node label, so the node caps and retainNodes have no case here, and a
// JavaScript registry is recorded to from one thread, so neither have the concurrency cases.
import { describe, expect, it } from 'vitest';
import { VERSION } from '../version.js';
import { encodeJsonMetrics, encodePrometheusText } from './encoders.js';
import { defineFamily, type MetricFamily } from './family.js';
import {
  bookkeepingFamilies,
  MAXIMUM_COUNT,
  MAXIMUM_SERIES,
  MetricRegistry,
  type MetricsSnapshot,
} from './registry.js';

const results = ['opened', 'refused'] as const;
/** Enough values that two labels of them make more series than the cap. */
const many = Array.from({ length: 100 }, (_, index) => `v${index}`);

const rejects = defineFamily('rejects_total', 'counter', 'Rejects.');
const active = defineFamily('active', 'gauge', 'Active.');
const handshakeSeconds = defineFamily('handshake_seconds', 'summary', 'Handshakes.', {
  unit: 'seconds',
});
const handshakes = defineFamily('handshakes_total', 'counter', 'Handshakes, by result.', {
  labels: { result: results },
});
const wide = defineFamily('wide_total', 'counter', 'Two labels of many values.', {
  labels: { a: many, b: many },
});
const catalogue = [rejects, active, handshakeSeconds, handshakes, wide];

const registry = () => new MetricRegistry(catalogue, 1_700_000_000);

function samples(snapshot: MetricsSnapshot, family: MetricFamily) {
  return snapshot.families.find((f) => f.name === family.exportedName)?.samples ?? [];
}

function value(snapshot: MetricsSnapshot, family: MetricFamily, labels = {}) {
  const sample = samples(snapshot, family).find(
    (s) => JSON.stringify(s.labels) === JSON.stringify(labels),
  );
  return sample && 'value' in sample ? sample.value : undefined;
}

const dropped = (snapshot: MetricsSnapshot, family: MetricFamily) =>
  value(snapshot, bookkeepingFamilies.metricsSeriesDroppedTotal, { family: family.name }) ?? 0;
const seriesCount = (snapshot: MetricsSnapshot) =>
  value(snapshot, bookkeepingFamilies.metricsSeries) ?? -1;

describe('MetricRegistry', () => {
  it('records counters, gauges and durations', () => {
    const r = registry();
    r.increment(rejects, {});
    r.increment(rejects, {}, 4);
    r.set(active, 7, {});
    r.set(active, 5, {});
    r.observe(handshakeSeconds, 0.25, {});
    r.observe(handshakeSeconds, 0.75, {});
    const snapshot = r.snapshot(1);
    expect(value(snapshot, rejects)).toBe(5);
    expect(value(snapshot, active)).toBe(5);
    expect(samples(snapshot, handshakeSeconds)).toStrictEqual([{ labels: {}, count: 2, sum: 1 }]);
  });

  it('splits series by label', () => {
    const r = registry();
    r.increment(handshakes, { result: 'opened' });
    r.increment(handshakes, { result: 'opened' });
    r.increment(handshakes, { result: 'refused' });
    const snapshot = r.snapshot(1);
    expect(value(snapshot, handshakes, { result: 'opened' })).toBe(2);
    expect(value(snapshot, handshakes, { result: 'refused' })).toBe(1);
  });

  it('writes its start time, build info and series count', () => {
    const snapshot = registry().snapshot(1_700_000_050);
    expect(value(snapshot, bookkeepingFamilies.startTimeSeconds)).toBe(1_700_000_000);
    expect(samples(snapshot, bookkeepingFamilies.buildInfo)).toStrictEqual([
      { labels: { version: VERSION }, value: 1 },
    ]);
    expect(seriesCount(snapshot)).toBe(0);
    expect(snapshot.process).toStrictEqual({
      role: 'neuron',
      version: VERSION,
      startedAt: 1_700_000_000,
      collectedAt: 1_700_000_050,
    });
  });

  it('lists an unlabeled family only once it is recorded to', () => {
    const r = registry();
    const names = () => r.snapshot(1).families.map((f) => f.name);
    expect(names()).toStrictEqual([
      'neuron_build_info',
      'neuron_metrics_series',
      'neuron_start_time_seconds',
    ]);
    r.increment(rejects, {}, 0);
    expect(names()).toContain('neuron_rejects_total');
  });

  it('lets no caller write its own families', () => {
    const r = registry();
    const { startTimeSeconds, buildInfo, metricsSeries, metricsSeriesDroppedTotal } =
      bookkeepingFamilies;
    r.set(startTimeSeconds, 5, {});
    r.set(buildInfo, 2, { version: VERSION });
    r.set(metricsSeries, 99, {});
    r.increment(metricsSeriesDroppedTotal, {});
    const snapshot = r.snapshot(1);
    expect(value(snapshot, startTimeSeconds)).toBe(1_700_000_000);
    expect(value(snapshot, buildInfo, { version: VERSION })).toBe(1);
    expect(seriesCount(snapshot)).toBe(0);
    expect(dropped(snapshot, startTimeSeconds)).toBe(1);
    expect(dropped(snapshot, buildInfo)).toBe(1);
    expect(dropped(snapshot, metricsSeries)).toBe(1);
    expect(dropped(snapshot, metricsSeriesDroppedTotal)).toBe(1);
  });

  it('drops and counts a sample that does not fit its family', () => {
    const r = registry();
    const anyLabels = (labels: Record<string, string>) => labels as never;
    r.increment(handshakes, anyLabels({})); // a label is missing
    r.increment(handshakes, anyLabels({ result: 'timed_out' })); // not one of its values
    r.increment(handshakes, anyLabels({ outcome: 'opened' })); // another label
    r.increment(handshakes, anyLabels({ result: 'opened', extra: 'opened' })); // an extra label
    r.increment(handshakes, Object.create({ result: 'opened' }) as never); // inherited, not its own
    r.increment(active, {}); // a gauge is not a counter
    r.set(rejects, 1, {}); // a counter is not a gauge
    r.observe(rejects, 1, {}); // nor a duration
    r.set(active, 1, anyLabels({ result: 'opened' })); // a label it does not have
    const snapshot = r.snapshot(1);
    expect(dropped(snapshot, handshakes)).toBe(5);
    expect(dropped(snapshot, active)).toBe(2);
    expect(dropped(snapshot, rejects)).toBe(2);
    expect(seriesCount(snapshot)).toBe(0);
  });

  it('drops and counts a value its kind does not take', () => {
    const r = registry();
    r.set(active, NaN, {});
    r.set(active, Infinity, {});
    r.observe(handshakeSeconds, -1, {});
    r.observe(handshakeSeconds, NaN, {});
    r.observe(handshakeSeconds, Infinity, {});
    r.increment(rejects, {}, -1);
    r.increment(rejects, {}, 1.5);
    r.increment(rejects, {}, 2 ** 53);
    r.increment(rejects, {}, NaN);
    const snapshot = r.snapshot(1);
    expect(dropped(snapshot, active)).toBe(2);
    expect(dropped(snapshot, handshakeSeconds)).toBe(3);
    expect(dropped(snapshot, rejects)).toBe(4);
    expect(seriesCount(snapshot)).toBe(0);
  });

  it('saturates a counter at the largest exact count instead of wrapping', () => {
    const r = registry();
    r.increment(rejects, {}, MAXIMUM_COUNT);
    r.increment(rejects, {}, 5);
    expect(value(r.snapshot(1), rejects)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it(`holds at most ${MAXIMUM_SERIES} series, and counts what it refuses`, () => {
    const r = registry();
    let attempted = 0;
    for (const a of many) {
      for (const b of many) {
        attempted++;
        r.increment(wide, { a, b });
      }
    }
    expect(attempted).toBeGreaterThan(MAXIMUM_SERIES);
    let snapshot = r.snapshot(1);
    expect(seriesCount(snapshot)).toBe(MAXIMUM_SERIES);
    expect(samples(snapshot, wide)).toHaveLength(MAXIMUM_SERIES);
    expect(dropped(snapshot, wide)).toBe(attempted - MAXIMUM_SERIES);

    r.increment(wide, { a: 'v0', b: 'v0' });
    r.set(active, 1, {});
    snapshot = r.snapshot(2);
    expect(value(snapshot, wide, { a: 'v0', b: 'v0' })).toBe(2);
    expect(value(snapshot, active)).toBeUndefined();
    expect(dropped(snapshot, active)).toBe(1);
    expect(seriesCount(snapshot)).toBe(MAXIMUM_SERIES);
  });

  it('ignores a family of another catalogue, which it has no name to count under', () => {
    const r = registry();
    const stranger = defineFamily('rejects_total', 'counter', 'Another family of the same name.');
    r.increment(stranger, {});
    const snapshot = r.snapshot(1);
    expect(value(snapshot, rejects)).toBeUndefined();
    expect(samples(snapshot, bookkeepingFamilies.metricsSeriesDroppedTotal)).toStrictEqual([]);
  });

  it('refuses a catalogue that lists a name twice, or one of its own', () => {
    expect(() => new MetricRegistry([rejects, rejects], 0)).toThrow(/listed twice/);
    const own = defineFamily('metrics_series', 'gauge', 'Not the registry’s.');
    expect(() => new MetricRegistry([own], 0)).toThrow(/listed twice/);
  });

  it('gives the same bytes for the same records in any order', () => {
    const records: ((r: MetricRegistry) => void)[] = [];
    for (const a of many.slice(0, 12)) records.push((r) => r.increment(wide, { a, b: 'v1' }));
    for (const result of results) records.push((r) => r.increment(handshakes, { result }));
    records.push((r) => r.observe(handshakeSeconds, 0.5, {}));
    records.push((r) => r.set(active, 2, {}));
    records.push((r) => r.increment(handshakes, { result: 'timed_out' } as never));
    let seed = 7n;
    const random = () => {
      seed = (seed * 6_364_136_223_846_793_005n + 1_442_695_040_888_963_407n) % 2n ** 64n;
      return Number(seed >> 11n) / 2 ** 53;
    };
    const texts = new Set<string>();
    const documents = new Set<string>();
    for (let round = 0; round < 12; round++) {
      const shuffled = records
        .map((record) => ({ record, key: random() }))
        .sort((a, b) => a.key - b.key);
      const r = registry();
      for (const { record } of shuffled) record(r);
      texts.add(encodePrometheusText(r.snapshot(1)));
      documents.add(encodeJsonMetrics(r.snapshot(1)));
    }
    expect(texts.size).toBe(1);
    expect(documents.size).toBe(1);
  });

  it('orders families by exported name and samples by their label values', () => {
    const r = registry();
    for (const b of ['v2', 'v10', 'v1']) r.increment(wide, { a: 'v0', b });
    r.increment(wide, { a: 'v1', b: 'v0' });
    const snapshot = r.snapshot(1);
    const names = snapshot.families.map((f) => f.name);
    expect(names).toStrictEqual([...names].sort());
    expect(samples(snapshot, wide).map((s) => s.labels)).toStrictEqual([
      { a: 'v0', b: 'v1' },
      { a: 'v0', b: 'v10' },
      { a: 'v0', b: 'v2' },
      { a: 'v1', b: 'v0' },
    ]);
  });

  it('drops a duration whose sum overflows, and still encodes', () => {
    const r = registry();
    r.observe(handshakeSeconds, Number.MAX_VALUE, {});
    r.observe(handshakeSeconds, Number.MAX_VALUE, {});
    const snapshot = r.snapshot(1);
    expect(samples(snapshot, handshakeSeconds)).toStrictEqual([
      { labels: {}, count: 1, sum: Number.MAX_VALUE },
    ]);
    expect(dropped(snapshot, handshakeSeconds)).toBe(1);
    expect(() => encodeJsonMetrics(snapshot)).not.toThrow();
  });

  it('starts no series for a first observation it refuses', () => {
    const r = registry();
    r.observe(handshakeSeconds, Infinity, {});
    expect(seriesCount(r.snapshot(1))).toBe(0);
  });
});
