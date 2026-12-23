// The key a client's address is limited by. Where the address comes from is the target's: the
// Cloudflare Worker reads the address Cloudflare saw, and the generic binary its socket's, or the
// one its trusted proxies forwarded (trusted-proxies.ts). The key goes to the address limits and nowhere else: never to a metric, a log or an
// answer.

/** The longest an address is as text: an IPv6 address ending in an IPv4 one. */
const MAXIMUM_ADDRESS_LENGTH = 45;

/**
 * The key for `address`, given as text: an IPv4 address as its dotted quad, and an IPv6 address
 * as its /64, the least a network is given, so a client cannot leave its allowance by moving
 * within its own network. An IPv4-mapped IPv6 address is keyed as its IPv4 address. Anything
 * else, a list of addresses, a zone or a value that is not text included, has no key: the edge
 * then skips the address limits, rather than share one allowance among every caller whose address
 * it cannot read, which one such caller could spend for all of them.
 */
export function clientAddressKey(address: unknown): string | undefined {
  if (typeof address !== 'string' || address.length > MAXIMUM_ADDRESS_LENGTH) return undefined;
  if (!address.includes(':')) return ipv4(address)?.join('.');
  const groups = ipv6(address);
  if (groups === undefined) return undefined;
  const [a, b, c, d, e, f, g = 0, h = 0] = groups;
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0xffff) {
    return [g >> 8, g & 0xff, h >> 8, h & 0xff].join('.');
  }
  return `${groups
    .slice(0, 4)
    .map((group) => group.toString(16))
    .join(':')}::/64`;
}

/** An IPv4 address's four octets, each 1 to 3 decimal digits. */
export function ipv4(text: string): number[] | undefined {
  const parts = text.split('.');
  if (parts.length !== 4) return undefined;
  const octets = parts.map((part) => (/^[0-9]{1,3}$/.test(part) ? Number(part) : NaN));
  return octets.every((octet) => octet <= 255) ? octets : undefined;
}

/** An IPv6 address's eight groups (RFC 4291, section 2.2), an IPv4 ending taken as the last two. */
export function ipv6(text: string): number[] | undefined {
  let head = text;
  let tail: number[] = [];
  if (text.includes('.')) {
    const at = text.lastIndexOf(':');
    const quad = ipv4(text.slice(at + 1));
    if (quad === undefined) return undefined;
    const [a = 0, b = 0, c = 0, d = 0] = quad;
    tail = [(a << 8) | b, (c << 8) | d];
    // The colon before the IPv4 ending separates; it is kept only as half of a `::`.
    head = text.endsWith('::', at + 1) ? text.slice(0, at + 1) : text.slice(0, at);
  }
  const halves = head.split('::');
  if (halves.length > 2) return undefined;
  const left = hexGroups(halves[0] ?? '');
  const right = halves.length === 2 ? hexGroups(halves[1] ?? '') : [];
  if (left === undefined || right === undefined) return undefined;
  const missing = 8 - tail.length - left.length - right.length;
  // A `::` stands for at least one group of zeros; without one, every group is written.
  if (halves.length === 2 ? missing < 1 : missing !== 0) return undefined;
  return [...left, ...new Array<number>(missing).fill(0), ...right, ...tail];
}

/** The groups of `part`, 1 to 4 hex digits each between colons; none when it is empty. */
function hexGroups(part: string): number[] | undefined {
  if (part === '') return [];
  const groups = part.split(':');
  if (!groups.every((group) => /^[0-9a-fA-F]{1,4}$/.test(group))) return undefined;
  return groups.map((group) => parseInt(group, 16));
}
