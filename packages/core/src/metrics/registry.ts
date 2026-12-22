// A process's metrics in memory, as the engine's MetricRegistry keeps them (docs/spec/metrics.md):
// the series of a compiled catalogue, a cap on how many there are, and a count of every sample
// dropped. Neuron has no roster, so no family has a node label, and no fleet id is ever a label
// value: a family counts across every fleet a Neuron serves.
import { VERSION } from '../version.js';
import {
  defineFamily,
  fitSample,
  type MetricFamily,
  type MetricKind,
  type MetricLabels,
  type MetricUnit,
} from './family.js';
import type { MetricsSink } from './sink.js';

/** Series one registry holds, not counting its own bookkeeping. */
export const MAXIMUM_SERIES = 5_000;

/**
 * The largest count a counter or a duration's count reaches; it stays there rather than wrap. The
 * largest integer a double, and so the export, carries exactly.
 */
export const MAXIMUM_COUNT = Number.MAX_SAFE_INTEGER;

/** The families the registry writes itself, which no caller may record. */
export const bookkeepingFamilies = {
  startTimeSeconds: defineFamily(
    'start_time_seconds',
    'gauge',
    'Unix time the process started; counters restart from zero then.',
    { unit: 'seconds' },
  ),
  buildInfo: defineFamily('build_info', 'gauge', 'Always 1; the Neuron version is its label.', {
    labels: { version: [VERSION] },
  }),
  metricsSeries: defineFamily(
    'metrics_series',
    'gauge',
    "Series held by this process's registry, beyond its own bookkeeping.",
  ),
  metricsSeriesDroppedTotal: {
    ...defineFamily(
      'metrics_series_dropped_total',
      'counter',
      'Samples dropped: past the series cap, or not fitting their family.',
    ),
    labels: [{ name: 'family', values: 'families' }],
  } satisfies MetricFamily,
} as const;

const bookkeeping: ReadonlySet<MetricFamily> = new Set(Object.values(bookkeepingFamilies));

/** A point-in-time copy of a registry, which both encoders write. */
export interface MetricsSnapshot {
  readonly process: {
    /** Always `neuron`: the engine's roles are its coordinator and worker. */
    readonly role: 'neuron';
    readonly version: string;
    /** Unix seconds. */
    readonly startedAt: number;
    /** Unix seconds. */
    readonly collectedAt: number;
  };
  /** By exported name. */
  readonly families: readonly SnapshotFamily[];
}

export interface SnapshotFamily {
  /** The exported name, with the namespace. */
  readonly name: string;
  readonly type: MetricKind;
  readonly help: string;
  readonly unit?: MetricUnit;
  /** By their label values, in the family's label order. */
  readonly samples: readonly SnapshotSample[];
}

/** A counter's or a gauge's value, or a duration's count and sum. */
export type SnapshotSample =
  | { readonly labels: MetricLabels; readonly value: number }
  | { readonly labels: MetricLabels; readonly count: number; readonly sum: number };

interface Series {
  readonly family: MetricFamily;
  readonly labels: readonly string[];
  /** A counter's count, a gauge's value, or a duration's sum. */
  value: number;
  /** A duration's count. */
  count: number;
}

/**
 * The series of one catalogue. A sample that does not fit its family (its kind, its labels, a
 * label value outside its set, or a value its kind does not take), that writes a family the
 * registry keeps itself, or that would start a series past MAXIMUM_SERIES, is dropped, and counted
 * once under `metrics_series_dropped_total{family}`. That counter and the other bookkeeping
 * families sit outside the cap, so a full registry can still say what it dropped. A family of
 * another catalogue has no name here to be counted under, and is ignored.
 */
export class MetricRegistry implements MetricsSink {
  readonly #families: ReadonlyMap<string, MetricFamily>;
  readonly #series = new Map<string, Series>();
  /** By family name. */
  readonly #dropped = new Map<string, number>();
  readonly #startedAt: number;

  /** `startedAt` is the process's start, in Unix seconds. */
  constructor(catalogue: readonly MetricFamily[], startedAt: number) {
    const families = new Map<string, MetricFamily>();
    for (const family of [...bookkeeping, ...catalogue]) {
      if (families.has(family.name))
        throw new Error(`metric family ${family.name} is listed twice`);
      families.set(family.name, family);
    }
    this.#families = families;
    this.#startedAt = startedAt;
  }

  /** Adds `amount` to a counter, saturating at MAXIMUM_COUNT. */
  increment<L extends MetricLabels>(family: MetricFamily<L>, labels: NoInfer<L>, amount = 1): void {
    this.#record(family, 'counter', labels, amount, (series) => {
      series.value = Math.min(MAXIMUM_COUNT, series.value + amount);
      return true;
    });
  }

  /** Sets a gauge. A value that is not finite is dropped. */
  set<L extends MetricLabels>(family: MetricFamily<L>, value: number, labels: NoInfer<L>): void {
    this.#record(family, 'gauge', labels, value, (series) => {
      series.value = value;
      return true;
    });
  }

  /** Adds one duration, in seconds; one negative, not finite, or overflowing the sum is dropped. */
  observe<L extends MetricLabels>(
    family: MetricFamily<L>,
    seconds: number,
    labels: NoInfer<L>,
  ): void {
    this.#record(family, 'summary', labels, seconds, (series) => {
      const sum = series.value + seconds;
      if (!Number.isFinite(sum)) return false;
      series.value = sum;
      series.count = Math.min(MAXIMUM_COUNT, series.count + 1);
      return true;
    });
  }

  /** Every series, in a fixed order: families by exported name, samples by their label values. */
  snapshot(collectedAt: number): MetricsSnapshot {
    const { startTimeSeconds, buildInfo, metricsSeries, metricsSeriesDroppedTotal } =
      bookkeepingFamilies;
    const samples = new Map<
      MetricFamily,
      { labels: readonly string[]; sample: SnapshotSample }[]
    >();
    const add = (family: MetricFamily, labels: readonly string[], sample: SnapshotSample) => {
      const entries = samples.get(family);
      if (entries) entries.push({ labels, sample });
      else samples.set(family, [{ labels, sample }]);
    };
    const labeled = (family: MetricFamily, values: readonly string[]) =>
      Object.fromEntries(family.labels.map((spec, index) => [spec.name, values[index] ?? '']));

    add(startTimeSeconds, [], { labels: {}, value: this.#startedAt });
    add(buildInfo, [VERSION], { labels: { version: VERSION }, value: 1 });
    add(metricsSeries, [], { labels: {}, value: this.#series.size });
    for (const [name, count] of this.#dropped) {
      add(metricsSeriesDroppedTotal, [name], { labels: { family: name }, value: count });
    }
    for (const { family, labels, value, count } of this.#series.values()) {
      const sample =
        family.kind === 'summary'
          ? { labels: labeled(family, labels), count, sum: value }
          : { labels: labeled(family, labels), value };
      add(family, labels, sample);
    }

    const families = [...samples]
      .sort(([a], [b]) => compare(a.exportedName, b.exportedName))
      .map(([family, entries]) => ({
        name: family.exportedName,
        type: family.kind,
        help: family.help,
        ...(family.unit ? { unit: family.unit } : {}),
        samples: entries.sort((a, b) => compareLists(a.labels, b.labels)).map((e) => e.sample),
      }));
    return {
      process: { role: 'neuron', version: VERSION, startedAt: this.#startedAt, collectedAt },
      families,
    };
  }

  /** `update` changes the series' value, or returns false, before changing it, to refuse it. */
  #record(
    family: MetricFamily,
    kind: MetricKind,
    labels: MetricLabels,
    value: number,
    update: (series: Series) => boolean,
  ): void {
    if (this.#families.get(family.name) !== family) return;
    const values = bookkeeping.has(family) ? undefined : fitSample(family, kind, labels, value);
    if (!values) return this.#drop(family);
    const key = JSON.stringify([family.name, ...values]);
    const held = this.#series.get(key);
    if (!held && this.#series.size >= MAXIMUM_SERIES) return this.#drop(family);
    const series = held ?? { family, labels: values, value: 0, count: 0 };
    if (!update(series)) return this.#drop(family);
    if (!held) this.#series.set(key, series);
  }

  #drop(family: MetricFamily): void {
    this.#dropped.set(
      family.name,
      Math.min(MAXIMUM_COUNT, (this.#dropped.get(family.name) ?? 0) + 1),
    );
  }
}

/** By UTF-16 code unit, the same in every locale. */
export function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareLists(a: readonly string[], b: readonly string[]): number {
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    const order = compare(a[index] ?? '', b[index] ?? '');
    if (order !== 0) return order;
  }
  return a.length - b.length;
}
