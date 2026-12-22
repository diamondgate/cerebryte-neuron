// The engine's encoder tests (Tests/CerebryteMetricsTests/PrometheusTextEncoderTests.swift and
// JSONMetricsEncoderTests.swift), with its parser written from the text format's grammar.
import { describe, expect, it } from 'vitest';
import { VERSION } from '../version.js';
import { encodeJsonMetrics, encodePrometheusText, formatValue } from './encoders.js';
import { defineFamily } from './family.js';
import { MetricRegistry, type MetricsSnapshot, type SnapshotFamily } from './registry.js';

interface ParsedSample {
  name: string;
  labels: Record<string, string>;
  value: number;
}

const NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const TYPES = new Set(['counter', 'gauge', 'summary', 'histogram', 'untyped']);

/**
 * A parser for the text exposition format, version 0.0.4, written from its grammar and strict
 * where the encoder must be: it throws on anything the grammar does not allow.
 */
function parseExposition(text: string) {
  const help = new Map<string, string>();
  const type = new Map<string, string>();
  const samples: ParsedSample[] = [];
  /** Family names in the order their HELP lines appear. */
  const order: string[] = [];
  if (text !== '' && !text.endsWith('\n')) throw new Error('no final line feed');
  let family: string | undefined;
  for (const line of text.split('\n').slice(0, -1)) {
    if (line.startsWith('# HELP ')) {
      const rest = line.slice(7);
      const name = rest.split(' ', 1)[0] ?? '';
      requireName(name);
      if (help.has(name)) throw new Error(`second HELP for ${name}`);
      family = name;
      help.set(name, unescape(rest.slice(name.length + 1), false));
      order.push(name);
    } else if (line.startsWith('# TYPE ')) {
      const parts = line.slice(7).split(' ');
      const [name = '', kind = ''] = parts;
      if (parts.length !== 2 || !TYPES.has(kind)) throw new Error(`bad TYPE line ${line}`);
      if (type.has(name) || name !== family) throw new Error(`misplaced TYPE for ${name}`);
      type.set(name, kind);
    } else {
      const sample = parseSample(line);
      if (family === undefined || !type.has(family)) throw new Error(`sample before its TYPE`);
      const belongs =
        sample.name === family ||
        (type.get(family) === 'summary' &&
          [`${family}_sum`, `${family}_count`].includes(sample.name));
      if (!belongs) throw new Error(`${sample.name} is outside family ${family}`);
      samples.push(sample);
    }
  }
  return { help, type, samples, order };
}

function requireName(name: string) {
  if (!NAME.test(name)) throw new Error(`bad name ${name}`);
}

function unescape(text: string, quote: boolean): string {
  let output = '';
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (character !== '\\') {
      output += character;
      continue;
    }
    const escaped = text[++index];
    if (escaped === '\\') output += '\\';
    else if (escaped === 'n') output += '\n';
    else if (escaped === '"' && quote) output += '"';
    else throw new Error(`bad escape in ${text}`);
  }
  return output;
}

function parseSample(line: string): ParsedSample {
  let rest = line;
  const name = /^[^{ ]*/.exec(rest)?.[0] ?? '';
  requireName(name);
  rest = rest.slice(name.length);
  const labels: Record<string, string> = {};
  if (rest.startsWith('{')) {
    rest = rest.slice(1);
    while (!rest.startsWith('}')) {
      const label = /^[^=]*/.exec(rest)?.[0] ?? '';
      requireName(label);
      rest = rest.slice(label.length);
      if (!rest.startsWith('="')) throw new Error(`label without a quoted value: ${line}`);
      rest = rest.slice(2);
      let raw = '';
      while (rest !== '' && !rest.startsWith('"')) {
        const character = rest[0] ?? '';
        raw += character;
        rest = rest.slice(1);
        if (character === '\\' && rest !== '') {
          raw += rest[0];
          rest = rest.slice(1);
        }
      }
      if (!rest.startsWith('"')) throw new Error(`unterminated label value: ${line}`);
      rest = rest.slice(1);
      if (Object.hasOwn(labels, label)) throw new Error(`repeated label ${label}`);
      labels[label] = unescape(raw, true);
      if (rest.startsWith(',')) rest = rest.slice(1);
    }
    rest = rest.slice(1);
  }
  if (!rest.startsWith(' ')) throw new Error(`no space before the value: ${line}`);
  const text = rest.slice(1);
  const special: Record<string, number> = { NaN: NaN, '+Inf': Infinity, '-Inf': -Infinity };
  if (Object.hasOwn(special, text)) return { name, labels, value: special[text] ?? NaN };
  if (!/^-?[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?$/.test(text)) throw new Error(`bad value ${text}`);
  return { name, labels, value: Number(text) };
}

const snapshot = (families: SnapshotFamily[]): MetricsSnapshot => ({
  process: { role: 'neuron', version: '0.0.0', startedAt: 1, collectedAt: 2 },
  families,
});

const reasons = defineFamily('rejects_total', 'counter', 'Rejects, by operation and reason.', {
  labels: { operation: ['hello', 'frame'], reason: ['expired', 'malformed'] },
});
const active = defineFamily('active', 'gauge', 'Active.');
const seconds = defineFamily('request_seconds', 'summary', 'Requests.', {
  unit: 'seconds',
  labels: { operation: ['hello', 'frame'] },
});
const bands = defineFamily('oldest_wait_seconds', 'gauge', 'Oldest wait, by band.', {
  unit: 'seconds',
  labels: { band: ['urgent', 'batch', 'ci'] },
});
const catalogue = [reasons, active, seconds, bands];

describe('encodePrometheusText', () => {
  it('escapes backslash, double quote and line feed in a label value', () => {
    const awkward = 'back\\slash "quoted" line\nbreak';
    const text = encodePrometheusText(
      snapshot([
        {
          name: 'neuron_x_total',
          type: 'counter',
          help: 'h',
          samples: [{ labels: { reason: awkward }, value: 1 }],
        },
      ]),
    );
    expect(text).toContain('neuron_x_total{reason="back\\\\slash \\"quoted\\" line\\nbreak"} 1');
    expect(parseExposition(text).samples[0]?.labels.reason).toBe(awkward);
  });

  it('escapes backslash and line feed in help, but not double quotes', () => {
    const text = encodePrometheusText(
      snapshot([{ name: 'neuron_x', type: 'gauge', help: 'a \\ b\nc "d"', samples: [] }]),
    );
    expect(text).toContain('# HELP neuron_x a \\\\ b\\nc "d"');
    expect(parseExposition(text).help.get('neuron_x')).toBe('a \\ b\nc "d"');
  });

  it('writes one HELP, then one TYPE, then the samples of each family', () => {
    const r = new MetricRegistry(catalogue, 100);
    r.increment(reasons, { operation: 'hello', reason: 'expired' });
    r.increment(reasons, { operation: 'frame', reason: 'expired' });
    r.set(active, 3, {});
    r.observe(seconds, 0.25, { operation: 'hello' });
    const text = encodePrometheusText(r.snapshot(200));
    const parsed = parseExposition(text);
    expect(new Set(parsed.order).size).toBe(parsed.order.length);
    expect(new Set(parsed.order)).toStrictEqual(new Set(parsed.type.keys()));
    expect(parsed.type.get('neuron_rejects_total')).toBe('counter');
    expect(parsed.type.get('neuron_active')).toBe('gauge');
    expect(parsed.type.get('neuron_request_seconds')).toBe('summary');
    expect(text.split('# HELP neuron_rejects_total').length).toBe(2);
    expect(parsed.samples.filter((s) => s.name === 'neuron_rejects_total')).toHaveLength(2);
  });

  it('writes a duration as its sum and count, without buckets', () => {
    const r = new MetricRegistry(catalogue, 0);
    r.observe(seconds, 0.5, { operation: 'frame' });
    r.observe(seconds, 1.5, { operation: 'frame' });
    const text = encodePrometheusText(r.snapshot(1));
    expect(text).toContain('neuron_request_seconds_sum{operation="frame"} 2\n');
    expect(text).toContain('neuron_request_seconds_count{operation="frame"} 2\n');
    expect(text).not.toContain('_bucket');
    expect(text).not.toContain('quantile');
  });

  it('writes families and samples in a stable order', () => {
    const r = new MetricRegistry(catalogue, 0);
    for (const band of ['batch', 'urgent', 'ci'] as const) r.set(bands, 1, { band });
    r.set(active, 1, {});
    const first = encodePrometheusText(r.snapshot(1));
    expect(encodePrometheusText(r.snapshot(1))).toBe(first);
    const { order, samples } = parseExposition(first);
    expect(order).toStrictEqual([...order].sort());
    expect(samples.flatMap((s) => (s.labels.band ? [s.labels.band] : []))).toStrictEqual([
      'batch',
      'ci',
      'urgent',
    ]);
  });

  it('writes values as the format reads them', () => {
    expect(formatValue(NaN)).toBe('NaN');
    expect(formatValue(Infinity)).toBe('+Inf');
    expect(formatValue(-Infinity)).toBe('-Inf');
    expect(formatValue(0)).toBe('0');
    expect(formatValue(-0)).toBe('0');
    expect(formatValue(42)).toBe('42');
    expect(formatValue(-7)).toBe('-7');
    expect(formatValue(0.5)).toBe('0.5');
    expect(formatValue(1_700_000_000.25)).toBe('1700000000.25');
    expect(formatValue(999_999_999_999_999)).toBe('999999999999999');
    expect(formatValue(-999_999_999_999_999)).toBe('-999999999999999');
    for (const value of [1e15, -1e15, 1e20, 1e21, 1e-7, 123_456_789_012_345_680, 2 ** 53 - 1]) {
      const written = formatValue(value);
      expect(written).toMatch(/^-?[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?$/);
      expect(Number(written)).toBe(value);
    }
    const text = encodePrometheusText(
      snapshot([
        {
          name: 'neuron_x',
          type: 'gauge',
          help: 'h',
          samples: [
            { labels: { a: '1' }, value: NaN },
            { labels: { a: '2' }, value: Infinity },
            { labels: { a: '3' }, value: -Infinity },
          ],
        },
      ]),
    );
    const parsed = parseExposition(text).samples.map((s) => s.value);
    expect(parsed).toStrictEqual([NaN, Infinity, -Infinity]);
  });

  it('writes a complete registry the grammar parses', () => {
    const r = new MetricRegistry(catalogue, 1_700_000_000);
    r.increment(reasons, { operation: 'frame', reason: 'malformed' });
    r.set(active, 2, {});
    r.increment(reasons, { operation: 'frame', reason: 'unknown' } as never);
    const { samples } = parseExposition(encodePrometheusText(r.snapshot(1_700_000_100)));
    expect(samples).toContainEqual({
      name: 'neuron_start_time_seconds',
      labels: {},
      value: 1_700_000_000,
    });
    expect(samples).toContainEqual({
      name: 'neuron_build_info',
      labels: { version: VERSION },
      value: 1,
    });
    expect(samples).toContainEqual({ name: 'neuron_metrics_series', labels: {}, value: 2 });
    expect(samples).toContainEqual({
      name: 'neuron_metrics_series_dropped_total',
      labels: { family: 'rejects_total' },
      value: 1,
    });
  });

  it('writes an empty snapshot as empty text', () => {
    expect(encodePrometheusText(snapshot([]))).toBe('');
  });
});

describe('encodeJsonMetrics', () => {
  const populated = () => {
    const r = new MetricRegistry(catalogue, 100);
    r.increment(reasons, { operation: 'hello', reason: 'expired' }, 3);
    r.set(bands, 2.5, { band: 'ci' });
    r.observe(seconds, 0.5, { operation: 'hello' });
    return r;
  };

  it('has the documented shape', () => {
    const document = JSON.parse(encodeJsonMetrics(populated().snapshot(250)));
    expect(Object.keys(document)).toStrictEqual(['families', 'process']);
    expect(document.process).toStrictEqual({
      collected_at: 250,
      role: 'neuron',
      started_at: 100,
      version: VERSION,
    });
    const family = (name: string) =>
      document.families.find((f: { name: string }) => f.name === name);
    const rejects = family('neuron_rejects_total');
    expect(Object.keys(rejects)).toStrictEqual(['help', 'name', 'samples', 'type']);
    expect(rejects.type).toBe('counter');
    expect(rejects.samples).toStrictEqual([
      { labels: { operation: 'hello', reason: 'expired' }, value: 3 },
    ]);
    expect(family('neuron_oldest_wait_seconds').unit).toBe('seconds');
    const durations = family('neuron_request_seconds');
    expect(durations.type).toBe('summary');
    expect(durations.samples).toStrictEqual([
      { count: 1, labels: { operation: 'hello' }, sum: 0.5 },
    ]);
  });

  it('sorts the keys of every object', () => {
    const text = encodeJsonMetrics(populated().snapshot(250));
    const sorted = (value: unknown): boolean =>
      Array.isArray(value)
        ? value.every(sorted)
        : typeof value !== 'object' || value === null
          ? true
          : Object.keys(value).join() === Object.keys(value).sort().join() &&
            Object.values(value).every(sorted);
    expect(sorted(JSON.parse(text))).toBe(true);
    expect(text).toContain('"labels":{"operation":"hello","reason":"expired"}');
  });

  it('gives the same bytes for the same snapshot', () => {
    const taken = populated().snapshot(250);
    expect(encodeJsonMetrics(taken)).toBe(encodeJsonMetrics(taken));
  });

  it('refuses a value that is not finite, rather than writing it', () => {
    for (const value of [NaN, Infinity]) {
      const family = { name: 'neuron_x', type: 'gauge' as const, help: 'h' };
      expect(() =>
        encodeJsonMetrics(snapshot([{ ...family, samples: [{ labels: {}, value }] }])),
      ).toThrow(RangeError);
    }
    const summary = { name: 'neuron_s', type: 'summary' as const, help: 'h' };
    expect(() =>
      encodeJsonMetrics(snapshot([{ ...summary, samples: [{ labels: {}, count: 1, sum: NaN }] }])),
    ).toThrow(RangeError);
  });
});
