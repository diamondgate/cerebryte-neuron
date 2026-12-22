import { describe, expect, it } from 'vitest';
import { ConfigError, MAXIMUM_FLEETS, parseConfig } from './config.js';

const FLEET = '6f1d3c1e-9a4b-4c55-8e2a-3b7d9f0a1c24';
const OTHER = '0b9e8f4a-2c61-4d3e-9f70-5a1b2c3d4e5f';
const fleetId = (index: number) =>
  `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`;
const fleets = (...ids: string[]) => JSON.stringify({ fleets: ids.map((id) => ({ id })) });

describe('parseConfig', () => {
  it('reads the fleet allowlist, keyed by fleet id', () => {
    const config = parseConfig(fleets(FLEET, OTHER));
    expect([...config.fleets.keys()]).toStrictEqual([FLEET, OTHER]);
    expect(config.fleets.get(FLEET)).toStrictEqual({ id: FLEET });
  });

  it('accepts an empty allowlist', () => {
    expect(parseConfig('{"fleets":[]}').fleets.size).toBe(0);
  });

  it(`accepts ${MAXIMUM_FLEETS} fleets, and refuses one more`, () => {
    const ids = Array.from({ length: MAXIMUM_FLEETS + 1 }, (_, index) => fleetId(index));
    expect(parseConfig(fleets(...ids.slice(0, MAXIMUM_FLEETS))).fleets.size).toBe(MAXIMUM_FLEETS);
    expect(() => parseConfig(fleets(...ids))).toThrow(ConfigError);
  });

  it('refuses a fleet listed twice', () => {
    expect(() => parseConfig(fleets(FLEET, OTHER, FLEET))).toThrow(ConfigError);
  });

  it.each([
    ['uppercase', FLEET.toUpperCase()],
    ['mixed case', `6F1D3C1E${FLEET.slice(8)}`],
    ['braces', `{${FLEET}}`],
    ['no hyphens', FLEET.replaceAll('-', '')],
    ['a URN', `urn:uuid:${FLEET}`],
    ['a short group', FLEET.slice(1)],
    ['a long group', `${FLEET}0`],
    ['a non-hex digit', `${FLEET.slice(0, -1)}g`],
    ['whitespace', ` ${FLEET}`],
    ['a trailing newline', `${FLEET}\n`],
    ['the empty string', ''],
  ])('refuses a fleet id with %s', (_, id) => {
    expect(() => parseConfig(fleets(id))).toThrow(ConfigError);
  });

  it.each([
    ['an unknown top-level field', { fleets: [], limits: {} }],
    ['an unknown fleet field', { fleets: [{ id: FLEET, vault: 'x' }] }],
    ['no fleets', {}],
    ['fleets that are not a list', { fleets: { id: FLEET } }],
    ['a fleet that is not an object', { fleets: [FLEET] }],
    ['a fleet without an id', { fleets: [{}] }],
    ['an id that is not a string', { fleets: [{ id: 42 }] }],
    ['a list', [{ id: FLEET }]],
    ['null', null],
  ])('refuses %s', (_, value) => {
    expect(() => parseConfig(JSON.stringify(value))).toThrow(ConfigError);
  });

  it.each([
    ['the empty string', ''],
    ['text that is not JSON', 'fleets'],
    ['truncated JSON', '{"fleets":['],
  ])('refuses %s', (_, text) => {
    expect(() => parseConfig(text)).toThrow(ConfigError);
  });

  it.each([[undefined], [null], [{ fleets: [] }], [42]])(
    'refuses %o, which is not text',
    (value) => {
      expect(() => parseConfig(value as unknown as string)).toThrow(ConfigError);
    },
  );

  it('names where the configuration is wrong, never the value it holds', () => {
    const miscased = 'ffffffff-ffff-4fff-bfff-FFFFFFFFFFFF';
    expect(() => parseConfig(fleets(OTHER, miscased))).toThrow(/fleets\.1\.id/);
    expect(() => parseConfig(fleets(OTHER, miscased))).not.toThrow(/FFFFFFFFFFFF/);
  });
});
