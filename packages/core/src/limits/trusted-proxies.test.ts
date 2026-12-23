import { describe, expect, it } from 'vitest';
import { ConfigError } from '../config.js';
import { clientAddressKey } from './address.js';
import {
  canonicalAddress,
  forwardedClientAddress,
  isLoopbackAddress,
  isPeerAddress,
  parseTrustedProxies,
} from './trusted-proxies.js';

// Documentation addresses only (RFC 5737, RFC 3849): 192.0.2.0/24, 198.51.100.0/24 and
// 203.0.113.0/24 for IPv4, 2001:db8::/32 for IPv6.
const PROXY = '192.0.2.10';
const OTHER_PROXY = '192.0.2.11';
const CLIENT = '203.0.113.7';
const SPOOFED = '198.51.100.99';

const none = parseTrustedProxies(undefined);
const proxies = parseTrustedProxies(`${PROXY}, ${OTHER_PROXY}, 2001:db8:a::/48`);
const from = (peer: string | undefined, forwardedFor?: string | null) =>
  forwardedClientAddress(peer, forwardedFor, proxies);

describe('parseTrustedProxies', () => {
  it.each([undefined, '', ' ', '\t \t'])('lists no proxy for %o', (text) => {
    expect(parseTrustedProxies(text).blocks).toStrictEqual([]);
  });

  it('takes addresses and blocks of either version, trimmed of spaces and tabs', () => {
    const { blocks } = parseTrustedProxies(
      ' 192.0.2.1,\t198.51.100.0/24 ,2001:db8::1, 2001:db8:a::/48,10.0.0.0/8,fc00::/7 ',
    );
    expect(blocks.map(({ version, prefix }) => [version, prefix])).toStrictEqual([
      [4, 32],
      [4, 24],
      [6, 128],
      [6, 48],
      [4, 8],
      [6, 7],
    ]);
  });

  it('takes an IPv4-mapped block of /104, which is /8', () => {
    const { blocks } = parseTrustedProxies('::ffff:10.0.0.0/104');
    expect(blocks.map(({ version, prefix }) => [version, prefix])).toStrictEqual([[4, 8]]);
  });

  it('takes an IPv4-mapped address or block as IPv4', () => {
    const { blocks } = parseTrustedProxies('::ffff:192.0.2.1, ::ffff:198.51.100.0/120');
    expect(blocks.map(({ version, prefix }) => [version, prefix])).toStrictEqual([
      [4, 32],
      [4, 24],
    ]);
    const mapped = parseTrustedProxies('::ffff:198.51.100.0/120');
    expect(forwardedClientAddress('198.51.100.5', CLIENT, mapped)).toBe(CLIENT);
  });

  it.each([
    ['0.0.0.0/0', '192.0.2.1, 0.0.0.0/0', 2],
    ['::/0', '::/0', 1],
    ['::ffff:0:0/96, which is 0.0.0.0/0', '::ffff:0:0/96', 1],
    ['::ffff:0.0.0.0/96', '192.0.2.1,::ffff:0.0.0.0/96', 2],
    ['an IPv4 block of /7', '0.0.0.0/7', 1],
    ['an IPv4 block of /1', '128.0.0.0/1', 1],
    ['an IPv6 block of /6', '2001:db8::1, fc00::/6', 2],
    ['an IPv6 block of /1', '::/1', 1],
    ['an IPv4-mapped block of /103, which is /7', '::ffff:0.0.0.0/103', 1],
  ])('refuses %s, which trusts too many addresses', (_, text, position) => {
    expect(() => parseTrustedProxies(text)).toThrow(
      new ConfigError(`trusted proxies: entry ${position} trusts too many addresses`),
    );
  });

  it.each([
    ['an empty entry', '192.0.2.1,,192.0.2.2', 2],
    ['a trailing comma', '192.0.2.1,', 2],
    ['a leading comma', ',192.0.2.1', 1],
    ['a host name', '192.0.2.1, proxy.example.com', 2],
    ['an address with a port', '192.0.2.1:8080', 1],
    ['an IPv6 address in brackets', '[2001:db8::1]', 1],
    ['an IPv6 address with a zone', 'fe80::1%eth0', 1],
    ['an IPv4 prefix past 32', '192.0.2.0/33', 1],
    ['an IPv6 prefix past 128', '2001:db8::/129', 1],
    ['an empty prefix', '192.0.2.0/', 1],
    ['a prefix with a leading zero', '192.0.2.0/024', 1],
    ['a signed prefix', '192.0.2.0/+24', 1],
    ['two prefixes', '192.0.2.0/24/24', 1],
    ['bits set past the prefix', '192.0.2.1/24', 1],
    ['IPv6 bits set past the prefix', '2001:db8::1/64', 1],
    ['an IPv4-mapped block shorter than its IPv4 part', '::ffff:0.0.0.0/95', 1],
    ['an octet with a leading zero', '192.0.2.010', 1],
    ['an octet past 255', '192.0.2.256', 1],
    ['three octets', '192.0.2', 1],
    ['a space within an entry', '192.0.2.1 192.0.2.2', 1],
    ['a newline', '192.0.2.1\n', 1],
  ])('refuses %s, naming the entry by position without quoting it', (_, text, position) => {
    let thrown: unknown;
    try {
      parseTrustedProxies(text);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ConfigError);
    const message = (thrown as Error).message;
    expect(message).toBe(`trusted proxies: entry ${position} is not an IP address or a CIDR block`);
  });
});

describe('forwardedClientAddress', () => {
  describe('from a peer that is not a trusted proxy', () => {
    it('is the peer', () => {
      expect(from(CLIENT)).toBe(CLIENT);
    });

    it.each([
      ['an address', SPOOFED],
      ['a trusted proxy', PROXY],
      ['a chain', `${SPOOFED}, ${PROXY}`],
      ['garbage', 'not an address'],
      ['nothing', ''],
    ])('ignores an X-Forwarded-For of %s the client sent', (_, forwardedFor) => {
      expect(from(CLIENT, forwardedFor)).toBe(CLIENT);
    });

    it('ignores X-Forwarded-For when no proxy is trusted at all', () => {
      expect(forwardedClientAddress(PROXY, SPOOFED, none)).toBe(PROXY);
      expect(forwardedClientAddress('127.0.0.1', SPOOFED, none)).toBe('127.0.0.1');
    });
  });

  describe('from a trusted proxy', () => {
    it('is the address the proxy forwarded', () => {
      expect(from(PROXY, CLIENT)).toBe(CLIENT);
    });

    it('is the proxy itself without X-Forwarded-For', () => {
      expect(from(PROXY)).toBe(PROXY);
      expect(from(PROXY, null)).toBe(PROXY);
    });

    it('takes the rightmost untrusted entry, never one the client put to its left', () => {
      expect(from(PROXY, `${SPOOFED}, ${CLIENT}`)).toBe(CLIENT);
      expect(from(PROXY, `${SPOOFED},${SPOOFED}, ${CLIENT}`)).toBe(CLIENT);
    });

    it('skips trusted proxies from the right', () => {
      expect(from(PROXY, `${SPOOFED}, ${CLIENT}, ${OTHER_PROXY}`)).toBe(CLIENT);
      expect(from(PROXY, `${CLIENT}, 2001:db8:a:1::5, ${OTHER_PROXY}`)).toBe(CLIENT);
    });

    it('stops at a malformed entry, and is then the last trusted hop', () => {
      expect(from(PROXY, `${SPOOFED}, garbage`)).toBe(PROXY);
      expect(from(PROXY, `${SPOOFED}, garbage, ${OTHER_PROXY}`)).toBe(OTHER_PROXY);
      expect(from(PROXY, `${CLIENT}, ,`)).toBe(PROXY);
      expect(from(PROXY, '')).toBe(PROXY);
    });

    it.each([
      ['a port', `${SPOOFED}:443`],
      ['an IPv6 address with a port', '[2001:db8::7]:443'],
      ['a zone', 'fe80::7%eth0'],
      ['a host name', 'client.example.com'],
      ['unknown', 'unknown'],
      ['a Forwarded element', `for=${SPOOFED}`],
      ['a quoted address', `"${SPOOFED}"`],
      ['an octet with a leading zero', '203.0.113.007'],
      ['an octet past 255', '203.0.113.256'],
      ['two addresses without a comma', `${SPOOFED} ${CLIENT}`],
      ['an address in brackets that is IPv4', `[${SPOOFED}]`],
      ['an unclosed bracket', '[2001:db8::7'],
      ['nine IPv6 groups', '2001:db8:1:2:3:4:5:6:7'],
    ])('takes an entry with %s as malformed', (_, entry) => {
      expect(from(PROXY, `${CLIENT}, ${entry}`)).toBe(PROXY);
    });

    it('takes an IPv6 entry with or without brackets, in one spelling', () => {
      expect(from(PROXY, '2001:DB8::7')).toBe('2001:db8:0:0:0:0:0:7');
      expect(from(PROXY, '[2001:db8::7]')).toBe('2001:db8:0:0:0:0:0:7');
    });

    it('trims spaces and tabs around each entry', () => {
      expect(from(PROXY, ` \t${CLIENT}\t , ${OTHER_PROXY} `)).toBe(CLIENT);
    });

    it('reads several X-Forwarded-For instances, comma-joined, as one list', () => {
      // As the Fetch API's Headers joins repeated instances, in order.
      expect(from(PROXY, `${SPOOFED}, ${CLIENT}, ${OTHER_PROXY}`)).toBe(CLIENT);
    });

    it('is the leftmost trusted hop when every entry is trusted', () => {
      expect(from(PROXY, `${OTHER_PROXY}, ${PROXY}`)).toBe(OTHER_PROXY);
      expect(from(PROXY, `2001:db8:a::1, ${OTHER_PROXY}`)).toBe('2001:db8:a:0:0:0:0:1');
    });

    it('matches a block by its prefix', () => {
      const blocks = parseTrustedProxies('198.51.100.0/25, 2001:db8:a::/48');
      expect(forwardedClientAddress('198.51.100.127', CLIENT, blocks)).toBe(CLIENT);
      expect(forwardedClientAddress('198.51.100.128', CLIENT, blocks)).toBe('198.51.100.128');
      expect(forwardedClientAddress('2001:db8:a:ffff::1', CLIENT, blocks)).toBe(CLIENT);
      expect(forwardedClientAddress('2001:db8:b::1', CLIENT, blocks)).toBe('2001:db8:b:0:0:0:0:1');
    });

    it('trusts no address of the other version than its block', () => {
      const half4 = parseTrustedProxies('127.0.0.0/8');
      expect(forwardedClientAddress('127.0.0.1', CLIENT, half4)).toBe(CLIENT);
      expect(forwardedClientAddress('2001:db8::1', CLIENT, half4)).toBe('2001:db8:0:0:0:0:0:1');
    });
  });

  describe('IPv4-mapped IPv6 addresses', () => {
    it('takes a mapped peer as its IPv4 address, to match and to key', () => {
      expect(from(`::ffff:${PROXY}`, CLIENT)).toBe(CLIENT);
      expect(from(`::ffff:${CLIENT}`)).toBe(CLIENT);
      expect(clientAddressKey(from(`::ffff:${CLIENT}`))).toBe(CLIENT);
    });

    it('takes a mapped entry as its IPv4 address, to match and to key', () => {
      expect(from(PROXY, `::ffff:${CLIENT}`)).toBe(CLIENT);
      expect(from(PROXY, `[::ffff:${CLIENT}]`)).toBe(CLIENT);
      expect(from(PROXY, `${CLIENT}, ::ffff:${OTHER_PROXY}`)).toBe(CLIENT);
      expect(from(PROXY, '::ffff:c000:20b')).toBe(OTHER_PROXY);
    });

    it('matches a trusted IPv4 address listed in its mapped spelling', () => {
      const mapped = parseTrustedProxies(`::ffff:${PROXY}`);
      expect(forwardedClientAddress(PROXY, CLIENT, mapped)).toBe(CLIENT);
      expect(forwardedClientAddress(`::ffff:${PROXY}`, CLIENT, mapped)).toBe(CLIENT);
    });

    it('keeps an IPv4-compatible address, which is not mapped, as IPv6', () => {
      expect(from(`::${PROXY}`, CLIENT)).toBe('0:0:0:0:0:0:c000:20a');
    });
  });

  describe('the peer', () => {
    it('drops a zone the runtime gives', () => {
      expect(from('fe80::1%en0')).toBe('fe80:0:0:0:0:0:0:1');
    });

    it.each([undefined, '', 'garbage', '192.0.2.010'])('has no address for %o', (peer) => {
      expect(from(peer, CLIENT)).toBeUndefined();
    });
  });

  it('gives an address clientAddressKey keys', () => {
    for (const address of [from(CLIENT), from(PROXY, '2001:db8:1:2::7')]) {
      expect(clientAddressKey(address)).toBeDefined();
    }
    expect(clientAddressKey(from(PROXY, '2001:db8:1:2::7'))).toBe('2001:db8:1:2::/64');
  });
});

describe('canonicalAddress', () => {
  it.each([
    ['192.0.2.1', '192.0.2.1'],
    ['::1', '0:0:0:0:0:0:0:1'],
    ['::ffff:127.0.0.1', '127.0.0.1'],
  ])('spells %s as %s', (text, canonical) => {
    expect(canonicalAddress(text)).toBe(canonical);
  });

  it.each(['', 'localhost', '[::1]', '::1%lo0', '127.0.0.1:80', '127.000.000.001'])(
    'refuses %o',
    (text) => {
      expect(canonicalAddress(text)).toBeUndefined();
    },
  );
});

describe('isPeerAddress', () => {
  it.each(['192.0.2.1', '2001:db8::1', '::ffff:192.0.2.1', 'fe80::1%en0'])(
    'takes %s as an address',
    (peer) => {
      expect(isPeerAddress(peer)).toBe(true);
    },
  );

  it.each(['', 'garbage', '192.0.2.010', '[::1]'])('takes %o as not an address', (peer) => {
    expect(isPeerAddress(peer)).toBe(false);
  });
});

describe('isLoopbackAddress', () => {
  it.each(['127.0.0.1', '127.255.0.9', '::1', '::ffff:127.0.0.1', '0:0:0:0:0:0:0:1'])(
    'takes %s as loopback',
    (address) => {
      expect(isLoopbackAddress(address)).toBe(true);
    },
  );

  it.each(['128.0.0.1', '192.0.2.1', '::', '::2', '::127.0.0.1', '2001:db8::1', 'garbage', ''])(
    'takes %o as not loopback',
    (address) => {
      expect(isLoopbackAddress(address)).toBe(false);
    },
  );
});
