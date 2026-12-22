// The signed-object framing of the engine's docs/spec/signed-object.md (protocol 1.0, suite 1),
// matching its SignedObject: a strict parser, the signature context and the content hash. Parsing
// checks structure only; nothing in an object is trustworthy before SignedObjectVerifier accepts it.

/** Stable rejection reasons, in the order the verifier checks them; used as metric labels. */
export const signedObjectRejectionReasons = [
  // Step 1: structure, floors and signatures.
  'malformed',
  'protocol_version_below_floor',
  'unsupported_protocol_version',
  'signer_list_mismatch',
  'unknown_suite',
  'suite_below_floor',
  'unexpected_object_type',
  'presence_signer_mismatch',
  'unsupported_signer_reference',
  'development_signer_not_accepted',
  'unknown_signer',
  'invalid_signature',
  'body_digest_mismatch',
  // Step 2: freshness.
  'wrong_fleet',
  'wrong_audience',
  'stale_epoch',
  'lifetime_too_long',
  'not_yet_valid',
  'expired',
  'replayed',
  'replay_store_unavailable',
  // Step 3: the signer in the verifier's roster. roster_stale can also come from step 1.
  'roster_stale',
  'signer_not_active',
  'signer_expired',
  // Commit.
  'checked_by_another_verifier',
] as const;

export type SignedObjectRejectionReason = (typeof signedObjectRejectionReasons)[number];

export class SignedObjectRejection extends Error {
  readonly reason: SignedObjectRejectionReason;

  constructor(reason: SignedObjectRejectionReason, options?: ErrorOptions) {
    super(`signed object: ${reason}`, options);
    this.name = 'SignedObjectRejection';
    this.reason = reason;
  }
}

export interface ProtocolVersion {
  readonly major: number;
  readonly minor: number;
}

export type SignerReference =
  /** A roster identity, by its id; the signature role picks its identity or presence key. */
  | { readonly kind: 'roster-key'; readonly id: string }
  /** SHA-256 of a session certificate. Reserved: verifiers refuse it. */
  | { readonly kind: 'session-certificate'; readonly certificateHash: Uint8Array }
  /** The development key, resolved only by a directory in development mode. */
  | { readonly kind: 'development-key' };

export type SignatureRole = 'identity' | 'presence';

export interface SignatureLabel {
  readonly signer: SignerReference;
  readonly role: SignatureRole;
}

export interface SignatureSlot extends SignatureLabel {
  /** RFC 10073 composite signature. Malleable: never an identifier. */
  readonly signature: Uint8Array;
}

export interface SignedObjectHeader {
  readonly protocolVersion: ProtocolVersion;
  readonly suite: number;
  readonly objectType: string;
  /** UUID bytes in RFC 9562 order. */
  readonly fleetId: Uint8Array;
  /** 128 random bits; with the header signer, the object's identity and replay key. */
  readonly uniqueId: Uint8Array;
  /** Unix seconds, i64. */
  readonly issuedAt: bigint;
  /** Unix seconds, i64; greater than issuedAt. */
  readonly expiresAt: bigint;
  /** u64. */
  readonly epoch: bigint;
  /** u64: the roster the signer's authority comes from. */
  readonly rosterVersion: bigint;
  /** Makes the first signature, with its identity key: the object's author. */
  readonly signer: SignerReference;
  /** Makes the second signature, if any, with its presence key. */
  readonly presenceSigner: SignerReference | null;
  readonly audience: string;
}

export interface SignedObject {
  readonly header: SignedObjectHeader;
  /** The protected header exactly as received; signatures cover these bytes. */
  readonly encodedHeader: Uint8Array;
  /** SHA-256(salt || body), as carried; the verifier checks it. */
  readonly bodyDigest: Uint8Array;
  readonly salt: Uint8Array;
  readonly body: Uint8Array;
  readonly signatures: readonly SignatureSlot[];
}

const CURRENT_PROTOCOL_VERSION: ProtocolVersion = { major: 1, minor: 0 };
/** Verifiers accept the current and the previous minor version. */
const OLDEST_ACCEPTED_VERSION: ProtocolVersion = {
  major: CURRENT_PROTOCOL_VERSION.major,
  minor: Math.max(0, CURRENT_PROTOCOL_VERSION.minor - 1),
};

const DIGEST_LENGTH = 32;
const SALT_LENGTH = 32;
const UUID_LENGTH = 16;
const CERTIFICATE_HASH_LENGTH = 32;
const MAX_SIGNATURES = 2;
/** RFC 10073 carries len(ctx) in one byte. */
const MAX_CONTEXT_LENGTH = 255;
const MAX_TOKEN_LENGTH = 255;
const ROLES: Readonly<Record<number, SignatureRole>> = { 1: 'identity', 2: 'presence' };
const SIGNER_KINDS = { rosterKey: 1, sessionCertificate: 2, developmentKey: 3 } as const;

const malformed = () => new SignedObjectRejection('malformed');

/**
 * Parses strictly: exact lengths, no trailing bytes, known enumerations, a supported protocol
 * version, and signature slots exactly as the protected header lists them. Throws
 * SignedObjectRejection, in the engine's order: framing (malformed), version floor, newer version,
 * rest of the header (malformed), then signer_list_mismatch. Every field is an independent copy.
 * Anything but a Uint8Array is a TypeError: `new Uint8Array` would wrap an ArrayBuffer, not copy it.
 */
export function parseSignedObject(data: Uint8Array): SignedObject {
  const reader = new Reader(copyBytes(data, 'signed object'));
  const encodedHeader = reader.long();
  const bodyDigest = reader.bytes(DIGEST_LENGTH);
  const section = reader.long();
  if (section.length < SALT_LENGTH) throw malformed();
  const count = reader.u8();
  if (count < 1 || count > MAX_SIGNATURES) throw malformed();
  const signatures: SignatureSlot[] = [];
  for (let index = 0; index < count; index++) {
    const label = readLabel(reader);
    signatures.push({ ...label, signature: reader.long() });
  }
  if (!reader.atEnd) throw malformed();

  const header = parseHeader(encodedHeader);
  if (!sameLabels(signatures, signerList(header))) {
    throw new SignedObjectRejection('signer_list_mismatch');
  }
  return {
    header,
    encodedHeader,
    bodyDigest,
    salt: section.slice(0, SALT_LENGTH),
    body: section.slice(SALT_LENGTH),
    signatures,
  };
}

/** "cerebryte/v<major>/object/<objectType>": the context every signature of the object is bound to. */
export function signatureContext(
  header: Pick<SignedObjectHeader, 'protocolVersion' | 'objectType'>,
): string {
  return contextFor(header.protocolVersion.major, header.objectType);
}

/** M = ProtectedHeader || BodyDigest: the bytes every signature covers. */
export function signatureInput(object: SignedObject): Uint8Array<ArrayBuffer> {
  return concat(object.encodedHeader, object.bodyDigest);
}

/**
 * SHA-256(ProtectedHeader || BodyDigest), for chaining and addressing. It never covers signatures,
 * so a mirrored or recombined signature leaves it unchanged.
 */
export async function contentHash(object: SignedObject): Promise<Uint8Array> {
  return new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', signatureInput(object)));
}

/** The header's signature slots, in order: the identity label, then the presence label if any. */
function signerList(header: SignedObjectHeader): SignatureLabel[] {
  const labels: SignatureLabel[] = [{ signer: header.signer, role: 'identity' }];
  if (header.presenceSigner) labels.push({ signer: header.presenceSigner, role: 'presence' });
  return labels;
}

export function sameSignerReference(a: SignerReference, b: SignerReference): boolean {
  switch (a.kind) {
    case 'roster-key':
      return b.kind === 'roster-key' && a.id === b.id;
    case 'session-certificate':
      return b.kind === 'session-certificate' && bytesEqual(a.certificateHash, b.certificateHash);
    case 'development-key':
      return b.kind === 'development-key';
  }
}

/** The reference's wire encoding: a stable, self-delimiting storage key. */
export function encodeSignerReference(reference: SignerReference): Uint8Array<ArrayBuffer> {
  switch (reference.kind) {
    case 'roster-key': {
      const id = Uint8Array.from(reference.id, (c) => c.charCodeAt(0));
      return concat([SIGNER_KINDS.rosterKey, id.length], id);
    }
    case 'session-certificate':
      return concat([SIGNER_KINDS.sessionCertificate], reference.certificateHash);
    case 'development-key':
      return Uint8Array.of(SIGNER_KINDS.developmentKey);
  }
}

/** 1 to 255 bytes, each printable ASCII 0x21-0x7E. Checked on raw bytes, before any decoding. */
export function isToken(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 1 &&
    bytes.length <= MAX_TOKEN_LENGTH &&
    bytes.every((byte) => byte >= 0x21 && byte <= 0x7e)
  );
}

/** A copy of `data`, which must be a Uint8Array (a Buffer is one). */
export function copyBytes(data: Uint8Array, name: string): Uint8Array<ArrayBuffer> {
  if (!(data instanceof Uint8Array)) throw new TypeError(`${name} is not a Uint8Array`);
  return new Uint8Array(data);
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

export function concat(...parts: ArrayLike<number>[]): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

/** Reads the protocol version before anything else: another version may lay the rest out differently. */
function parseHeader(data: Uint8Array): SignedObjectHeader {
  const reader = new Reader(data);
  const protocolVersion = { major: reader.u16(), minor: reader.u16() };
  if (compareVersions(protocolVersion, OLDEST_ACCEPTED_VERSION) < 0) {
    throw new SignedObjectRejection('protocol_version_below_floor');
  }
  if (compareVersions(protocolVersion, CURRENT_PROTOCOL_VERSION) > 0) {
    throw new SignedObjectRejection('unsupported_protocol_version');
  }
  const suite = reader.u16();
  const objectType = reader.token();
  // The engine bounds the type by the context under the current major version: 235 bytes for v1.
  if (contextFor(CURRENT_PROTOCOL_VERSION.major, objectType).length > MAX_CONTEXT_LENGTH) {
    throw malformed();
  }
  const fleetId = reader.bytes(UUID_LENGTH);
  const uniqueId = reader.bytes(UUID_LENGTH);
  const issuedAt = reader.i64();
  const expiresAt = reader.i64();
  const epoch = reader.u64();
  const rosterVersion = reader.u64();

  // u8 count, then exactly one identity label first and at most one presence label after it.
  const count = reader.u8();
  if (count < 1 || count > MAX_SIGNATURES) throw malformed();
  const labels: SignatureLabel[] = [];
  for (let index = 0; index < count; index++) labels.push(readLabel(reader));
  const [first, ...rest] = labels;
  if (!first || first.role !== 'identity' || rest.some((label) => label.role !== 'presence')) {
    throw malformed();
  }

  const audience = reader.token();
  if (expiresAt <= issuedAt || !reader.atEnd) throw malformed();
  return {
    protocolVersion,
    suite,
    objectType,
    fleetId,
    uniqueId,
    issuedAt,
    expiresAt,
    epoch,
    rosterVersion,
    signer: first.signer,
    presenceSigner: rest[0]?.signer ?? null,
    audience,
  };
}

/** SignerReference, then the role byte. */
function readLabel(reader: Reader): SignatureLabel {
  let signer: SignerReference;
  switch (reader.u8()) {
    case SIGNER_KINDS.rosterKey:
      signer = { kind: 'roster-key', id: reader.token() };
      break;
    case SIGNER_KINDS.sessionCertificate:
      signer = {
        kind: 'session-certificate',
        certificateHash: reader.bytes(CERTIFICATE_HASH_LENGTH),
      };
      break;
    case SIGNER_KINDS.developmentKey:
      signer = { kind: 'development-key' };
      break;
    default:
      throw malformed();
  }
  const role = ROLES[reader.u8()];
  if (!role) throw malformed();
  return { signer, role };
}

function sameLabels(a: readonly SignatureLabel[], b: readonly SignatureLabel[]): boolean {
  return (
    a.length === b.length &&
    a.every((label, index) => {
      const other = b[index];
      return (
        other !== undefined &&
        label.role === other.role &&
        sameSignerReference(label.signer, other.signer)
      );
    })
  );
}

function compareVersions(a: ProtocolVersion, b: ProtocolVersion): number {
  return a.major !== b.major ? a.major - b.major : a.minor - b.minor;
}

function contextFor(major: number, objectType: string): string {
  return `cerebryte/v${major}/object/${objectType}`;
}

/**
 * Big-endian reads that throw `malformed` when the input runs out. Every length is checked against
 * what remains before anything is copied, so an untrusted length never sizes an allocation.
 */
class Reader {
  readonly #bytes: Uint8Array;
  #offset = 0;

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
  }

  get atEnd(): boolean {
    return this.#offset === this.#bytes.length;
  }

  /** A copy of the next `count` bytes. */
  bytes(count: number): Uint8Array<ArrayBuffer> {
    if (count > this.#bytes.length - this.#offset) throw malformed();
    const field = this.#bytes.slice(this.#offset, this.#offset + count);
    this.#offset += count;
    return field;
  }

  u8(): number {
    return Number(this.#unsigned(1));
  }

  u16(): number {
    return Number(this.#unsigned(2));
  }

  u64(): bigint {
    return this.#unsigned(8);
  }

  i64(): bigint {
    return BigInt.asIntN(64, this.#unsigned(8));
  }

  /** u32 length, then the bytes. */
  long(): Uint8Array<ArrayBuffer> {
    return this.bytes(Number(this.#unsigned(4)));
  }

  /** A u8-length field holding a token, checked on its bytes before they become a string. */
  token(): string {
    const bytes = this.bytes(this.u8());
    if (!isToken(bytes)) throw malformed();
    return String.fromCharCode(...bytes);
  }

  #unsigned(size: number): bigint {
    return this.bytes(size).reduce((value, byte) => (value << 8n) | BigInt(byte), 0n);
  }
}
