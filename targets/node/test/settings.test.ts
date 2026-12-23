import { ConfigError } from '@cerebryte-neuron/core';
import { describe, expect, it } from 'vitest';
import { readSettings } from '../src/settings.js';

const FLEET = '6f1d3c1e-9a4b-4c55-8e2a-3b7d9f0a1c24';
const FLEETS = JSON.stringify({ fleets: [{ id: FLEET }] });
/** A marker no message may quote. */
const MARKER = 'MARKER7f3a';

const read = (env: Record<string, string | undefined>) =>
  readSettings({ NEURON_FLEETS: FLEETS, ...env });

/** The ConfigError `read(env)` throws. */
function refusal(env: Record<string, string | undefined>): string {
  try {
    read(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    const message = (error as Error).message;
    expect(message).not.toContain(MARKER);
    return message;
  }
  throw new Error('read the settings');
}

describe('readSettings', () => {
  it('reads the fleets, and listens on loopback by default, trusting no proxy', () => {
    const settings = read({});
    expect([...settings.config.fleets.keys()]).toStrictEqual([FLEET]);
    expect(settings.listen).toStrictEqual({ host: '127.0.0.1', port: 8080 });
    expect(settings.operatorListen).toStrictEqual({ host: '127.0.0.1', port: 9090 });
    expect(settings.trustedProxies.blocks).toStrictEqual([]);
    expect(settings.maxConnections).toBe(1024);
  });

  it('takes an empty setting as unset', () => {
    const settings = read({
      NEURON_LISTEN: '',
      NEURON_OPERATOR_LISTEN: '',
      NEURON_TRUSTED_PROXIES: '',
      NEURON_MAX_CONNECTIONS: '',
    });
    expect(settings.listen).toStrictEqual({ host: '127.0.0.1', port: 8080 });
    expect(settings.operatorListen).toStrictEqual({ host: '127.0.0.1', port: 9090 });
    expect(settings.maxConnections).toBe(1024);
  });

  it.each([
    ['1', 1],
    ['512', 512],
    ['16384', 16384],
  ])('holds the public listener to NEURON_MAX_CONNECTIONS %s', (text, connections) => {
    expect(read({ NEURON_MAX_CONNECTIONS: text }).maxConnections).toBe(connections);
  });

  it.each([
    '0',
    '16385',
    '65535',
    '65536',
    '100000',
    '-1',
    '+5',
    '05',
    '1.5',
    '1e3',
    '0x10',
    ' 5',
    '5 ',
    MARKER,
  ])('refuses NEURON_MAX_CONNECTIONS %o, never quoting it', (text) => {
    expect(refusal({ NEURON_MAX_CONNECTIONS: text })).toBe(
      'NEURON_MAX_CONNECTIONS is not an integer from 1 to 16384',
    );
  });

  it.each([
    ['0.0.0.0:8080', { host: '0.0.0.0', port: 8080 }],
    ['[::]:8080', { host: '::', port: 8080 }],
    ['192.0.2.1:443', { host: '192.0.2.1', port: 443 }],
    ['[2001:db8::1]:65535', { host: '2001:db8::1', port: 65535 }],
    ['127.0.0.1:0', { host: '127.0.0.1', port: 0 }],
  ])('listens publicly on %s', (text, listen) => {
    expect(read({ NEURON_LISTEN: text }).listen).toStrictEqual(listen);
  });

  it.each([
    ['127.0.0.1:9091', { host: '127.0.0.1', port: 9091 }],
    ['127.10.20.30:9090', { host: '127.10.20.30', port: 9090 }],
    ['[::1]:9090', { host: '::1', port: 9090 }],
    ['[::ffff:127.0.0.1]:9090', { host: '::ffff:127.0.0.1', port: 9090 }],
  ])('listens for the operator on the loopback address %s', (text, listen) => {
    expect(read({ NEURON_OPERATOR_LISTEN: text }).operatorListen).toStrictEqual(listen);
  });

  it.each(['0.0.0.0:9090', '[::]:9090', '192.0.2.1:9090', '[2001:db8::1]:9090', '[::2]:9090'])(
    'refuses an operator listener on %s, which is not loopback',
    (text) => {
      expect(refusal({ NEURON_OPERATOR_LISTEN: text })).toBe(
        'NEURON_OPERATOR_LISTEN is not a loopback address (127.0.0.0/8 or ::1): the operator listener is never public',
      );
    },
  );

  it.each([
    ['a host name', 'localhost:8080'],
    ['no port', '127.0.0.1'],
    ['an empty port', '127.0.0.1:'],
    ['a port past 65535', '127.0.0.1:65536'],
    ['a port with a leading zero', '127.0.0.1:08080'],
    ['a signed port', '127.0.0.1:+80'],
    ['IPv6 without brackets', '::1:8080'],
    ['IPv4 in brackets', '[127.0.0.1]:8080'],
    ['an IPv6 zone', '[fe80::1%en0]:8080'],
    ['an octet with a leading zero', '127.0.0.01:8080'],
    ['a scheme', 'http://127.0.0.1:8080'],
    ['a path', '127.0.0.1:8080/'],
    ['spaces', ' 127.0.0.1:8080'],
    ['a marker', `${MARKER}:8080`],
  ])('refuses a listener address with %s, by name', (_, text) => {
    for (const name of ['NEURON_LISTEN', 'NEURON_OPERATOR_LISTEN']) {
      expect(refusal({ [name]: text })).toBe(
        `${name} is not an IP address and a port, as 127.0.0.1:8080 or [::1]:8080`,
      );
    }
  });

  it('reads the trusted proxies', () => {
    const { blocks } = read({ NEURON_TRUSTED_PROXIES: '127.0.0.1, 2001:db8::/32' }).trustedProxies;
    expect(blocks.map(({ version, prefix }) => [version, prefix])).toStrictEqual([
      [4, 32],
      [6, 32],
    ]);
  });

  it('refuses invalid trusted proxies by name and position, never quoting them', () => {
    expect(refusal({ NEURON_TRUSTED_PROXIES: `127.0.0.1, ${MARKER}` })).toBe(
      'NEURON_TRUSTED_PROXIES: trusted proxies: entry 2 is not an IP address or a CIDR block',
    );
  });

  it.each(['0.0.0.0/0', '::/0', '::ffff:0:0/96', '0.0.0.0/7', 'fc00::/6'])(
    'refuses trusted proxies of %s, which trusts too many addresses',
    (block) => {
      expect(refusal({ NEURON_TRUSTED_PROXIES: `127.0.0.1, ${block}` })).toBe(
        'NEURON_TRUSTED_PROXIES: trusted proxies: entry 2 trusts too many addresses',
      );
    },
  );

  it.each([undefined, ''])('refuses NEURON_FLEETS set to %o', (fleets) => {
    expect(refusal({ NEURON_FLEETS: fleets })).toBe('NEURON_FLEETS is not set');
  });

  it.each([
    ['not JSON', MARKER, 'NEURON_FLEETS: fleet configuration is not JSON'],
    [
      'an invalid fleet id',
      JSON.stringify({ fleets: [{ id: MARKER }] }),
      'NEURON_FLEETS: fleet configuration: fleets.0.id is not valid (invalid_format)',
    ],
    [
      'a field it does not know',
      JSON.stringify({ fleets: [], [MARKER]: true }),
      'NEURON_FLEETS: fleet configuration: the configuration is not valid (unrecognized_keys)',
    ],
  ])('refuses NEURON_FLEETS that is %s, by name, never quoting it', (_, fleets, message) => {
    expect(refusal({ NEURON_FLEETS: fleets })).toBe(message);
  });
});
