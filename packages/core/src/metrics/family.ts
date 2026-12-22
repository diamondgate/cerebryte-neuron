// The metric model of the engine's docs/spec/metrics.md, ported for Neuron: counters, gauges and
// durations, each declared as a family of a compiled catalogue. A family names its labels and every
// value each may take, so the set of names, labels and label values is closed: nothing is created
// at run time, and nothing a request carries becomes a label value.

/** What a family records. A duration is exported as a summary: a count and a sum, no buckets. */
export type MetricKind = 'counter' | 'gauge' | 'summary';

/** The unit of a family's value, which its name says. */
export type MetricUnit = 'seconds' | 'bytes' | 'millis';

/**
 * The namespace every exported name carries: Neuron's own, not the engine's `cerebryte_`. Neuron
 * is a separate process with a catalogue of its own, so its names must never collide with, or be
 * summed into, the engine's.
 */
export const METRIC_NAMESPACE = 'neuron_';

/** A sample's labels, by name. */
export type MetricLabels = Readonly<Record<string, string>>;

/** One label of a family and the values it may take. */
export interface LabelSpec {
  readonly name: string;
  /**
   * Every value the label may take, or `families` for the names of the registry's families: a
   * label only the registry itself writes.
   */
  readonly values: ReadonlySet<string> | 'families';
}

/** One metric of a catalogue; `L` is the labels its samples carry. */
export interface MetricFamily<L extends MetricLabels = MetricLabels> {
  /** The name without the namespace. */
  readonly name: string;
  /** The name a scraper sees. */
  readonly exportedName: string;
  readonly kind: MetricKind;
  readonly unit?: MetricUnit;
  /** One line. */
  readonly help: string;
  /** In the order the catalogue declares them. */
  readonly labels: readonly LabelSpec[];
  /** For types only, never set: the labels a sample of this family carries. */
  readonly sampleLabels?: L;
}

/**
 * A family of a catalogue, its labels declared in order with their values. Only a catalogue calls
 * this, so no family is made at run time.
 */
export function defineFamily<
  const L extends Record<string, readonly string[]> = Record<never, never>,
>(
  name: string,
  kind: MetricKind,
  help: string,
  options: { readonly unit?: MetricUnit; readonly labels?: L } = {},
): MetricFamily<{ readonly [K in keyof L]: L[K][number] }> {
  return {
    name,
    exportedName: METRIC_NAMESPACE + name,
    kind,
    ...(options.unit ? { unit: options.unit } : {}),
    help,
    labels: Object.entries(options.labels ?? {}).map(([label, values]) => ({
      name: label,
      values: new Set(values),
    })),
  };
}

/**
 * The sample's label values in its family's order, when the sample fits the family: of its kind,
 * with exactly its labels, each value one of its set, and a value its kind takes (a count is a
 * safe integer, at least 0; a gauge's value is finite; a duration is finite and at least 0).
 * Anything else does not fit, and is dropped by whoever records it.
 */
export function fitSample(
  family: MetricFamily,
  kind: MetricKind,
  labels: MetricLabels,
  value: number,
): readonly string[] | undefined {
  if (family.kind !== kind || !fitsKind(kind, value)) return undefined;
  if (Object.keys(labels).length !== family.labels.length) return undefined;
  const values: string[] = [];
  for (const spec of family.labels) {
    const given = Object.hasOwn(labels, spec.name) ? labels[spec.name] : undefined;
    if (spec.values === 'families' || given === undefined || !spec.values.has(given)) {
      return undefined;
    }
    values.push(given);
  }
  return values;
}

function fitsKind(kind: MetricKind, value: number): boolean {
  switch (kind) {
    case 'counter':
      return Number.isSafeInteger(value) && value >= 0;
    case 'gauge':
      return Number.isFinite(value);
    case 'summary':
      return Number.isFinite(value) && value >= 0;
  }
}
