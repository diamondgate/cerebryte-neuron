import { describe, expect, it } from 'vitest';
import { clientAddressKey } from './address.js';

describe('clientAddressKey', () => {
  it.each([
    ['192.0.2.1', '192.0.2.1'],
    ['0.0.0.0', '0.0.0.0'],
    ['255.255.255.255', '255.255.255.255'],
    ['192.000.002.001', '192.0.2.1'],
  ])('keys the IPv4 address %s as %s', (address, key) => {
    expect(clientAddressKey(address)).toBe(key);
  });

  it.each([
    ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2::/64'],
    ['2001:0DB8:0001:0002:aaaa:bbbb:cccc:dddd', '2001:db8:1:2::/64'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['2001:db8:0:0:1::', '2001:db8:0:0::/64'],
    ['::1', '0:0:0:0::/64'],
    ['::', '0:0:0:0::/64'],
    ['1:2:3:4:5:6:7::', '1:2:3:4::/64'],
    ['::2:3:4:5:6:7:8', '0:2:3:4::/64'],
    ['2001:db8:1:2:3:4:192.0.2.1', '2001:db8:1:2::/64'],
    ['::1.2.3.4', '0:0:0:0::/64'],
  ])('keys the IPv6 address %s as its /64, %s', (address, key) => {
    expect(clientAddressKey(address)).toBe(key);
  });

  it('keys every address in one /64 alike, and the next /64 apart', () => {
    const keys = ['2001:db8:a:b::1', '2001:db8:a:b:ffff:ffff:ffff:ffff', '2001:db8:a:b:1:2:3:4'];
    expect(new Set(keys.map(clientAddressKey))).toStrictEqual(new Set(['2001:db8:a:b::/64']));
    expect(clientAddressKey('2001:db8:a:c::1')).not.toBe(clientAddressKey('2001:db8:a:b::1'));
  });

  it.each([
    ['::ffff:192.0.2.1', '192.0.2.1'],
    ['::FFFF:192.0.2.1', '192.0.2.1'],
    ['0:0:0:0:0:ffff:c000:0201', '192.0.2.1'],
    ['::ffff:c000:201', '192.0.2.1'],
  ])('keys the IPv4-mapped address %s as its IPv4 address', (address, key) => {
    expect(clientAddressKey(address)).toBe(key);
  });

  it('keeps IPv4 and IPv6 keys apart', () => {
    expect(clientAddressKey('::c000:201')).not.toBe(clientAddressKey('192.0.2.1'));
    expect(clientAddressKey('::1.2.3.4')).not.toBe(clientAddressKey('1.2.3.4'));
  });

  it.each([
    ['nothing', undefined],
    ['an empty string', ''],
    ['a word', 'unknown'],
    ['a list of addresses', '192.0.2.1, 198.51.100.7'],
    ['a list without a space', '192.0.2.1,198.51.100.7'],
    ['an IPv6 list', '2001:db8::1,2001:db8::2'],
    ['spaces around it', ' 192.0.2.1 '],
    ['a port', '192.0.2.1:443'],
    ['brackets', '[2001:db8::1]'],
    ['an IPv6 address and a port', '[2001:db8::1]:443'],
    ['a zone', 'fe80::1%eth0'],
    ['three octets', '192.0.2'],
    ['five octets', '192.0.2.1.5'],
    ['an octet over 255', '192.0.2.256'],
    ['an octet of four digits', '192.0.2.0001'],
    ['an empty octet', '192..2.1'],
    ['a signed octet', '192.0.2.+1'],
    ['a hex octet', '0xc0.0.2.1'],
    ['an IPv4 address as one number', '3221225985'],
    ['seven groups', '1:2:3:4:5:6:7'],
    ['nine groups', '1:2:3:4:5:6:7:8:9'],
    ['eight groups and a ::', '1:2:3:4::5:6:7:8'],
    ['two ::', '2001::db8::1'],
    ['a :::', '2001:::1'],
    ['a leading colon', ':1:2:3:4:5:6:7'],
    ['a trailing colon', '1:2:3:4:5:6:7:'],
    ['a group of five digits', '2001:db8:1:2:3:4:5:66666'],
    ['a group that is not hex', '2001:db8:1:2:3:4:5:g'],
    ['an IPv4 ending not at the end', '::1.2.3.4:1'],
    ['an IPv4 ending with too many groups', '1:2:3:4:5:6:7:1.2.3.4'],
    ['a bad IPv4 ending', '::ffff:1.2.3.256'],
    ['an IPv4 ending alone after a colon', ':1.2.3.4'],
    ['a dot in a group', '1.2::3.4.5.6'],
  ])('has no key for %s', (_, address) => {
    expect(clientAddressKey(address)).toBeUndefined();
  });

  it.each([
    ['null', null],
    ['a number', 3221225985],
    ['an array', ['192.0.2.1']],
    ['a String object', new String('192.0.2.1')],
    ['an object with a length', { length: 7, toString: () => '192.0.2.1' }],
    ['a symbol', Symbol('192.0.2.1')],
  ])('has no key, without throwing, for %s', (_, address) => {
    expect(clientAddressKey(address)).toBeUndefined();
  });

  it('has no key for an address longer than any address is, without reading it all', () => {
    expect(clientAddressKey('1'.repeat(46))).toBeUndefined();
    expect(clientAddressKey(`${'1:'.repeat(1 << 20)}1`)).toBeUndefined();
    expect(clientAddressKey('ffff:ffff:ffff:ffff:ffff:ffff:255.255.255.255')).toBe(
      'ffff:ffff:ffff:ffff::/64',
    );
  });
});
