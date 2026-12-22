// The engine's two formats for a snapshot (docs/spec/metrics.md, "Formats"): the Prometheus text
// exposition format, version 0.0.4, and JSON. Both order their output, so the same snapshot always
// gives the same bytes.
import { compare, type MetricsSnapshot, type SnapshotSample } from './registry.js';

/**
 * The Prometheus text exposition format, version 0.0.4 (`text/plain; version=0.0.4`); OpenMetrics
 * is not written. One `HELP` and one `TYPE` line per family, then its samples, a duration as its
 * `_sum` and `_count`. Families are ordered by name, samples by their labels and labels by name.
 */
export function encodePrometheusText(snapshot: MetricsSnapshot): string {
  const lines: string[] = [];
  for (const family of [...snapshot.families].sort((a, b) => compare(a.name, b.name))) {
    lines.push(`# HELP ${family.name} ${escapeHelp(family.help)}`);
    lines.push(`# TYPE ${family.name} ${family.type}`);
    const samples = family.samples
      .map((sample) => ({ labels: renderLabels(sample.labels), sample }))
      .sort((a, b) => compare(a.labels, b.labels));
    for (const { labels, sample } of samples) {
      if ('count' in sample) {
        lines.push(`${family.name}_sum${labels} ${formatValue(sample.sum)}`);
        lines.push(`${family.name}_count${labels} ${formatValue(sample.count)}`);
      } else {
        lines.push(`${family.name}${labels} ${formatValue(sample.value)}`);
      }
    }
  }
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
}

/**
 * JSON: `process` (`role`, `version`, `started_at`, `collected_at`) and `families`, each with
 * its `name`, `type`, `help`, `unit` when it has one, and `samples`, each its `labels` and a
 * `value`, or a `count` and a `sum`. Times are Unix seconds; every object's keys are sorted.
 * Throws for a value that is not finite, which JSON cannot carry.
 */
export function encodeJsonMetrics(snapshot: MetricsSnapshot): string {
  const { role, version, startedAt, collectedAt } = snapshot.process;
  const document = {
    process: { role, version, started_at: startedAt, collected_at: collectedAt },
    families: snapshot.families.map((family) => ({
      name: family.name,
      type: family.type,
      help: family.help,
      ...(family.unit ? { unit: family.unit } : {}),
      samples: family.samples.map(jsonSample),
    })),
  };
  return JSON.stringify(sortKeys(document));
}

/**
 * A value as the text format reads it: `NaN`, `+Inf`, `-Inf`, an integer without a fraction, or
 * the shortest decimal that reads back the same. JavaScript writes an integer below 10^21 without
 * an exponent, where the engine switches to one at 10^15; both read back the same.
 */
export function formatValue(value: number): string {
  if (Number.isNaN(value)) return 'NaN';
  if (value === Infinity) return '+Inf';
  if (value === -Infinity) return '-Inf';
  return String(value);
}

function jsonSample(sample: SnapshotSample) {
  const numbers = 'count' in sample ? [sample.count, sample.sum] : [sample.value];
  if (!numbers.every(Number.isFinite)) throw new RangeError('a metric value is not finite');
  return 'count' in sample
    ? { labels: sample.labels, count: sample.count, sum: sample.sum }
    : { labels: sample.labels, value: sample.value };
}

/** `value` with the keys of every object in it sorted. */
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => compare(a, b))
      .map(([key, entry]) => [key, sortKeys(entry)]),
  );
}

function renderLabels(labels: Readonly<Record<string, string>>): string {
  const pairs = Object.entries(labels)
    .sort(([a], [b]) => compare(a, b))
    .map(([name, value]) => `${name}="${escapeLabelValue(value)}"`);
  return pairs.length === 0 ? '' : `{${pairs.join(',')}}`;
}

/** Backslash and line feed. */
function escapeHelp(text: string): string {
  return text.replaceAll('\\', '\\\\').replaceAll('\n', '\\n');
}

/** Backslash, double quote and line feed. */
function escapeLabelValue(text: string): string {
  return text.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n');
}
