// The engine's catalogue tests (Tests/CerebryteMetricsTests/CatalogueTests.swift), where they
// apply: Neuron has no node ids, and no operations guide reserving names.
import { describe, expect, it } from 'vitest';
import { edgeProblems } from '../problem.js';
import { edgeOperations, neuronCatalogue } from './catalogue.js';
import { METRIC_NAMESPACE, type MetricFamily } from './family.js';
import { bookkeepingFamilies, MetricRegistry } from './registry.js';

const all: readonly MetricFamily[] = [...Object.values(bookkeepingFamilies), ...neuronCatalogue];
const NAME = /^[a-z][a-z0-9_]*$/;

describe('the catalogue', () => {
  it('names every family once', () => {
    const names = all.map((f) => f.name);
    expect(new Set(names).size).toBe(names.length);
    expect(new Set(all.map((f) => f.exportedName)).size).toBe(names.length);
    expect(() => new MetricRegistry(neuronCatalogue, 0)).not.toThrow();
  });

  it.each(all.map((f) => [f.name, f] as const))(
    'gives %s a valid name and valid label names',
    (_, family) => {
      expect(family.name).toMatch(NAME);
      expect(family.name.startsWith(METRIC_NAMESPACE)).toBe(false);
      expect(family.exportedName).toBe(`neuron_${family.name}`);
      const labels = family.labels.map((l) => l.name);
      expect(new Set(labels).size).toBe(labels.length);
      for (const label of labels) {
        expect(label).toMatch(NAME);
        expect(label.startsWith('__') || label === 'le' || label === 'quantile').toBe(false);
      }
    },
  );

  it.each(all.map((f) => [f.name, f] as const))(
    'ends %s in _total if and only if it is a counter',
    (_, family) => {
      expect(family.name.endsWith('_total')).toBe(family.kind === 'counter');
    },
  );

  it.each(all.map((f) => [f.name, f] as const))('says the unit of %s in its name', (_, family) => {
    for (const unit of ['seconds', 'bytes', 'millis']) {
      expect(family.name.includes(`_${unit}`)).toBe(family.unit === unit);
    }
  });

  it.each(all.map((f) => [f.name, f] as const))('gives %s one line of help', (_, family) => {
    expect(family.help).not.toBe('');
    expect(family.help).not.toContain('\n');
  });

  it('lists the edge families with their labels', () => {
    expect(
      neuronCatalogue.map((f) => [f.exportedName, f.kind, f.labels.map((l) => l.name)]),
    ).toStrictEqual([
      ['neuron_edge_requests_total', 'counter', ['operation', 'status']],
      ['neuron_edge_rejects_total', 'counter', ['operation', 'reason']],
      ['neuron_edge_request_seconds', 'summary', ['operation']],
      ['neuron_edge_body_bytes_total', 'counter', ['operation']],
    ]);
  });

  it('closes every label to the operations, statuses and reasons the edge has', () => {
    const values = (family: MetricFamily, label: string) => {
      const spec = family.labels.find((l) => l.name === label)?.values;
      return spec instanceof Set ? [...spec].sort() : spec;
    };
    const [requests, rejects, seconds, bytes] = neuronCatalogue;
    const operations = [...edgeOperations].sort();
    for (const family of [requests, rejects, seconds, bytes]) {
      expect(values(family, 'operation')).toStrictEqual(operations);
    }
    expect(values(requests, 'status')).toStrictEqual(
      ['200', '400', '403', '404', '405', '413', '415', '500', '503', 'other'].sort(),
    );
    expect(values(rejects, 'reason')).toStrictEqual([...Object.keys(edgeProblems), 'other'].sort());
  });
});
