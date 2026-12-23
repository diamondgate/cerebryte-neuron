// The client's address behind trusted proxies, for a target that serves sockets: the generic binary
// speaks plain HTTP, and a reverse proxy or tunnel in front of it carries TLS, so the peer of its
// socket may be that proxy rather than the client. Only an address the operator lists is trusted
// to say who the client is, and only through X-Forwarded-For.
//
// The rule, decided for the generic binary:
// - A peer not in the list is the client, and X-Forwarded-For is ignored entirely: anyone can
//   send one.
// - A peer in the list is a proxy. X-Forwarded-For, every instance in order and comma-joined, is
//   walked from the right, each proxy having appended the address it saw. Trusted entries are
//   skipped, and the first entry not in the list is the client.
// - An entry that is not an IP address stops the walk, and the client is the last trusted hop
//   walked, the peer at the least: nothing to the left of a malformed entry is ever taken, since a
//   proxy that wrote it cannot be relied on to have written the rest.
// - A chain of trusted hops alone, or no header, gives the leftmost trusted hop walked, the peer
//   at the least. A proxy's own address is then limited, and its clients share its allowance:
//   they are limited too much, never too little.
// - An IPv4-mapped IPv6 address is taken as its IPv4 address, the peer, every entry and the list
//   alike, before anything is matched or keyed.
//
// No other header is read: not Forwarded, X-Real-IP, CF-Connecting-IP or any other, since a proxy
// that does not set one passes on whatever the client sent in it. An entry is an IPv4 address in
// dotted decimal, an IPv6 address, or an IPv6 address in brackets; one with a port, a zone, an
// octet with a leading zero (which some parsers read as octal), or anything else, is malformed.
// The address found is returned as text, for clientAddressKey, and goes nowhere else.
import { ConfigError } from '../config.js';
import { ipv4, ipv6 } from './address.js';

/** The longest an address is as text: an IPv6 address ending in an IPv4 one. */
const MAXIMUM_ADDRESS_LENGTH = 45;

/** An IP address as its bytes, 4 for IPv4 and 16 for IPv6. */
interface IpAddress {
  readonly version: 4 | 6;
  readonly bytes: readonly number[];
}

/**
 * The shortest prefix a trusted block may have: /8 for IPv4 and /7 for IPv6, the widest private
 * blocks (10.0.0.0/8, fc00::/7). A wider one, 0.0.0.0/0 and ::/0 above all, is no list of proxies
 * but much of the Internet, and would let its clients name their own addresses.
 */
const MINIMUM_PREFIX = { 4: 8, 6: 7 } as const;

/** The addresses whose first `prefix` bits are those of `bytes`. */
interface AddressBlock extends IpAddress {
  readonly prefix: number;
}

/** The proxies an operator trusts to say who the client is. */
export interface TrustedProxies {
  readonly blocks: readonly AddressBlock[];
}

/**
 * The trusted proxies `text` lists: IPv4 and IPv6 addresses and CIDR blocks, separated by commas,
 * each trimmed of spaces and tabs. Unset or blank lists none. Throws ConfigError, naming the
 * entry's position but never quoting it, for an entry that is empty, not an address, a prefix
 * that is out of range or written with a leading zero, a block with bits set past its prefix, or
 * a block wider than MINIMUM_PREFIX allows (an IPv4-mapped block by its IPv4 prefix).
 */
export function parseTrustedProxies(text: string | undefined): TrustedProxies {
  if (text === undefined || trimmed(text) === '') return { blocks: [] };
  const blocks = text.split(',').map((entry, index) => {
    const block = addressBlock(trimmed(entry));
    if (block === undefined) {
      throw new ConfigError(
        `trusted proxies: entry ${index + 1} is not an IP address or a CIDR block`,
      );
    }
    if (block.prefix < MINIMUM_PREFIX[block.version]) {
      throw new ConfigError(`trusted proxies: entry ${index + 1} trusts too many addresses`);
    }
    return block;
  });
  return { blocks };
}

/**
 * The client's address, as text, for a request whose socket's peer is `peer` and whose
 * X-Forwarded-For instances, comma-joined in order, are `forwardedFor`: by the rule above.
 * Undefined when the peer is not an address, which leaves the request without one.
 */
export function forwardedClientAddress(
  peer: string | undefined,
  forwardedFor: string | null | undefined,
  trusted: TrustedProxies,
): string | undefined {
  const from = peer === undefined ? undefined : peerAddress(peer);
  if (from === undefined) return undefined;
  let hop = from;
  if (trusts(trusted, hop) && typeof forwardedFor === 'string') {
    const entries = forwardedFor.split(',');
    for (let index = entries.length - 1; index >= 0; index--) {
      const entry = forwardedAddress(trimmed(entries[index] ?? ''));
      if (entry === undefined) break;
      if (!trusts(trusted, entry)) return addressText(entry);
      hop = entry;
    }
  }
  return addressText(hop);
}

/**
 * `text`'s address in one spelling, an IPv4-mapped address as its IPv4 address, or undefined when
 * it is not an IP address as an entry may be one (without brackets).
 */
export function canonicalAddress(text: string): string | undefined {
  const address = ipAddress(text);
  return address && addressText(address);
}

/** Whether `peer`, a socket's peer as the runtime gives it, is an address the edge can key. */
export function isPeerAddress(peer: string): boolean {
  return peerAddress(peer) !== undefined;
}

/** Whether `address`, a socket's peer as the runtime gives it, is a loopback address. */
export function isLoopbackAddress(address: string): boolean {
  const parsed = peerAddress(address);
  if (parsed === undefined) return false;
  if (parsed.version === 4) return parsed.bytes[0] === 127;
  return parsed.bytes.every((byte, index) => byte === (index === 15 ? 1 : 0));
}

/** `text` without the spaces and tabs around it (RFC 9110, section 5.6.3, OWS). */
function trimmed(text: string): string {
  return text.replace(/^[ \t]+|[ \t]+$/g, '');
}

/**
 * A socket's peer: an address, its zone dropped, since the runtime may give one for a link-local
 * peer and the zone says only which interface it came by.
 */
function peerAddress(peer: string): IpAddress | undefined {
  const zone = peer.indexOf('%');
  return ipAddress(zone === -1 ? peer : peer.slice(0, zone));
}

/** An X-Forwarded-For entry: an address, an IPv6 address perhaps in brackets. */
function forwardedAddress(entry: string): IpAddress | undefined {
  if (entry.startsWith('[') && entry.endsWith(']')) {
    const inner = entry.slice(1, -1);
    return inner.includes(':') ? ipAddress(inner) : undefined;
  }
  return ipAddress(entry);
}

/** An address or a CIDR block, a lone address as the block of only itself. */
function addressBlock(entry: string): AddressBlock | undefined {
  const slash = entry.indexOf('/');
  const written = slash === -1 ? entry : entry.slice(0, slash);
  const address = ipAddress(written);
  if (address === undefined) return undefined;
  // A block written in IPv6 but taken as IPv4 is a block of IPv4-mapped addresses.
  const mapped = address.version === 4 && written.includes(':');
  const bits = address.version === 4 ? 32 : 128;
  let prefix = bits;
  if (slash !== -1) {
    const digits = entry.slice(slash + 1);
    if (!/^(0|[1-9][0-9]{0,2})$/.test(digits)) return undefined;
    prefix = Number(digits) - (mapped ? 96 : 0);
    if (prefix < 0 || prefix > bits) return undefined;
  }
  const hostBitsClear = address.bytes.every((byte, index) => (byte & ~mask(prefix, index)) === 0);
  return hostBitsClear ? { ...address, prefix } : undefined;
}

/** Whether a block in `trusted` holds `address`. */
function trusts(trusted: TrustedProxies, address: IpAddress): boolean {
  return trusted.blocks.some(
    ({ version, bytes, prefix }) =>
      version === address.version &&
      address.bytes.every((byte, index) => (byte & mask(prefix, index)) === bytes[index]),
  );
}

/** The bits of the byte at `index` that a prefix of `prefix` bits covers. */
function mask(prefix: number, index: number): number {
  const covered = Math.min(8, Math.max(0, prefix - 8 * index));
  return (0xff << (8 - covered)) & 0xff;
}

/** An IP address written as an entry may be, without brackets, port or zone; mapped as IPv4. */
function ipAddress(text: string): IpAddress | undefined {
  if (text.length > MAXIMUM_ADDRESS_LENGTH || hasLeadingZeroOctet(text)) return undefined;
  if (!text.includes(':')) {
    const octets = ipv4(text);
    return octets && { version: 4, bytes: octets };
  }
  const groups = ipv6(text);
  if (groups === undefined) return undefined;
  const bytes = groups.flatMap((group) => [group >> 8, group & 0xff]);
  const mapped = bytes.slice(0, 10).every((byte) => byte === 0) && groups[5] === 0xffff;
  return mapped ? { version: 4, bytes: bytes.slice(12) } : { version: 6, bytes };
}

/** Whether the dotted part of `text`, if any, has an octet written with a leading zero. */
function hasLeadingZeroOctet(text: string): boolean {
  if (!text.includes('.')) return false;
  const dotted = text.slice(text.lastIndexOf(':') + 1);
  return dotted.split('.').some((octet) => octet.length > 1 && octet.startsWith('0'));
}

/** `address` as text: IPv4 in dotted decimal, IPv6 as its eight groups in lowercase hex. */
function addressText({ version, bytes }: IpAddress): string {
  if (version === 4) return bytes.join('.');
  const groups: string[] = [];
  for (let index = 0; index < 16; index += 2) {
    groups.push((((bytes[index] ?? 0) << 8) | (bytes[index + 1] ?? 0)).toString(16));
  }
  return groups.join(':');
}
