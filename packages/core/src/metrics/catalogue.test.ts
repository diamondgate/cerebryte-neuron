// The engine's catalogue tests (Tests/CerebryteMetricsTests/CatalogueTests.swift), where they
// apply: Neuron has no node ids, and no operations guide reserving names.
import { describe, expect, it } from 'vitest';
import { edgeProblems } from '../problem.js';
import { edgeOperations, errorClass, neuronCatalogue } from './catalogue.js';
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
    // The unit comes last, but for a counter's _total after it.
    if (family.unit !== undefined) {
      expect(family.name.replace(/_total$/, '').endsWith(`_${family.unit}`)).toBe(true);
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
      ['neuron_edge_internal_errors_total', 'counter', ['operation', 'error']],
      ['neuron_edge_limit_errors_total', 'counter', ['operation']],
      ['neuron_edge_config_errors_total', 'counter', ['setting']],
      ['neuron_http_errors_total', 'counter', ['error']],
      ['neuron_http_body_held_bytes', 'gauge', []],
    ]);
  });

  it('closes every label to the operations, statuses, reasons, errors and settings the edge has', () => {
    const values = (family: MetricFamily, label: string) => {
      const spec = family.labels.find((l) => l.name === label)?.values;
      return spec instanceof Set ? [...spec].sort() : spec;
    };
    const [
      requests,
      rejects,
      seconds,
      bytes,
      internalErrors,
      limitErrors,
      configErrors,
      httpErrors,
    ] = neuronCatalogue;
    const operations = [...edgeOperations].sort();
    for (const family of [requests, rejects, seconds, bytes, internalErrors, limitErrors]) {
      expect(values(family, 'operation')).toStrictEqual(operations);
    }
    expect(values(requests, 'status')).toStrictEqual(
      ['200', '400', '403', '404', '405', '413', '415', '429', '500', '503', 'other'].sort(),
    );
    expect(values(rejects, 'reason')).toStrictEqual([...Object.keys(edgeProblems), 'other'].sort());
    expect(values(internalErrors, 'error')).toStrictEqual(
      [
        'Error',
        'TypeError',
        'RangeError',
        'SyntaxError',
        'ReferenceError',
        'EvalError',
        'URIError',
        'AggregateError',
        'DOMException',
        'other',
      ].sort(),
    );
    expect(values(configErrors, 'setting')).toStrictEqual(['operator_token']);
    expect(values(httpErrors, 'error')).toStrictEqual(
      [
        'content_length',
        'incomplete',
        'timeout',
        'header_overflow',
        'reset',
        'connection_cap',
        'body_budget',
        'other',
      ].sort(),
    );
  });
});

describe('errorClass', () => {
  it.each([
    ['Error', new Error('MARKER-7f3a')],
    ['TypeError', new TypeError('MARKER-7f3a')],
    ['RangeError', new RangeError('MARKER-7f3a')],
    ['SyntaxError', new SyntaxError('MARKER-7f3a')],
    ['ReferenceError', new ReferenceError('MARKER-7f3a')],
    ['EvalError', new EvalError('MARKER-7f3a')],
    ['URIError', new URIError('MARKER-7f3a')],
    ['AggregateError', new AggregateError([], 'MARKER-7f3a')],
  ])('gives %s for its error', (name, error) => {
    expect(errorClass(error)).toBe(name);
  });

  it.each([
    ['without a name', new DOMException('MARKER-7f3a')],
    ['named for what went wrong', new DOMException('MARKER-7f3a', 'AbortError')],
    ['named as a standard error', new DOMException('MARKER-7f3a', 'SyntaxError')],
  ])('gives DOMException for a DOMException %s', (_, error) => {
    expect(errorClass(error)).toBe('DOMException');
  });

  it('gives the standard name an Error subclass keeps', () => {
    class Unreadable extends TypeError {}
    expect(errorClass(new Unreadable('MARKER-7f3a'))).toBe('TypeError');
  });

  it('gives other for an Error subclass that names itself', () => {
    class MarkerError extends Error {
      override name = 'MarkerError';
    }
    expect(errorClass(new MarkerError('MARKER-7f3a'))).toBe('other');
  });

  it('gives other for any name outside its set, other itself included', () => {
    const named = (name: string) => Object.assign(new Error('x'), { name });
    expect(errorClass(named('MARKER7f3a'))).toBe('other');
    expect(errorClass(named('other'))).toBe('other');
    expect(errorClass(named('constructor'))).toBe('other');
    expect(errorClass(named('__proto__'))).toBe('other');
  });

  it.each([
    ['a string', 'MARKER-7f3a'],
    ['undefined', undefined],
    ['null', null],
    ['an object', { name: 'TypeError' }],
    ['a number', 42],
  ])('gives other for a thrown value that is not an Error: %s', (_, thrown) => {
    expect(errorClass(thrown)).toBe('other');
  });

  it('gives other, without throwing, for an error whose name getter throws', () => {
    const hostile = new TypeError('x');
    Object.defineProperty(hostile, 'name', {
      get() {
        throw new Error('MARKER-7f3a');
      },
    });
    expect(errorClass(hostile)).toBe('other');
  });

  it('gives other, without throwing, for a value whose prototype cannot be read', () => {
    const hostile = new Proxy(new TypeError('x'), {
      getPrototypeOf() {
        throw new Error('MARKER-7f3a');
      },
    });
    expect(errorClass(hostile)).toBe('other');
  });
});
