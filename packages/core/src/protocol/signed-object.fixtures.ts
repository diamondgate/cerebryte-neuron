// Fixtures for the signed-object tests, written independently of the parser: an encoder for objects
// with any header, a throwaway composite signer, a manual clock and an in-memory replay store with
// the engine's semantics. Excluded from the build; keys are generated per run and never leave it.
import { messageRepresentative } from '../crypto/composite.js';
import type { ReplayKey, ReplayStore, VerifierClock } from './signed-object-verifier.js';

export type Reference =
  | { kind: 'roster-key'; id: string | ArrayLike<number> }
  | { kind: 'session-certificate'; certificateHash: ArrayLike<number> }
  | { kind: 'development-key' }
  /** Any kind byte, followed by nothing. */
  | { kind: 'raw'; byte: number };
/** 1 identity, 2 presence; any other value is written as is. */
export interface Label {
  signer: Reference;
  role: number;
}

export interface HeaderFields {
  major: number;
  minor: number;
  suite: number;
  objectType: string | ArrayLike<number>;
  fleetId: ArrayLike<number>;
  uniqueId: ArrayLike<number>;
  issuedAt: bigint;
  expiresAt: bigint;
  epoch: bigint;
  rosterVersion: bigint;
  signerList: Label[];
  audience: string | ArrayLike<number>;
}

export const IDENTITY = 1;
export const PRESENCE = 2;
export const NOW = 1_800_000_000n;
export const INT64_MIN = -(2n ** 63n);
export const INT64_MAX = 2n ** 63n - 1n;
export const UINT64_MAX = 2n ** 64n - 1n;

export const bytes = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
export const hex = (data: Uint8Array) =>
  Array.from(data, (byte) => byte.toString(16).padStart(2, '0')).join('');
export const uuid = (text: string) =>
  Uint8Array.from(text.replaceAll('-', '').match(/../g) ?? [], (pair) => parseInt(pair, 16));
export const concat = (...parts: ArrayLike<number>[]) =>
  Uint8Array.from(parts.flatMap((part) => Array.from(part)));
const text = (value: string | ArrayLike<number>) =>
  typeof value === 'string' ? new TextEncoder().encode(value) : Uint8Array.from(value);
const random = (length: number) => globalThis.crypto.getRandomValues(new Uint8Array(length));

export const FLEET = uuid('6F1D3C1E-9A4B-4C55-8E2A-3B7D9F0A1C24');
export const alice: Reference = { kind: 'roster-key', id: 'alice' };

export function headerFields(overrides: Partial<HeaderFields> = {}): HeaderFields {
  return {
    major: 1,
    minor: 0,
    suite: 1,
    objectType: 'job-spec',
    fleetId: FLEET,
    uniqueId: random(16),
    issuedAt: NOW,
    expiresAt: NOW + 3600n,
    epoch: 1n,
    rosterVersion: 1n,
    signerList: [{ signer: alice, role: IDENTITY }],
    audience: 'worker-1',
    ...overrides,
  };
}

const u16 = (value: number) => [value >> 8, value & 0xff];
const u32 = (value: number) => [
  value >>> 24,
  (value >>> 16) & 0xff,
  (value >>> 8) & 0xff,
  value & 0xff,
];
function u64(value: bigint) {
  const field = new Uint8Array(8);
  new DataView(field.buffer).setBigUint64(0, BigInt.asUintN(64, value));
  return field;
}
const short = (data: Uint8Array) => [data.length, ...data];
export const long = (data: ArrayLike<number>) => [...u32(data.length), ...Array.from(data)];

export function encodeLabel({ signer, role }: Label): number[] {
  switch (signer.kind) {
    case 'roster-key':
      return [1, ...short(text(signer.id)), role];
    case 'session-certificate':
      return [2, ...Array.from(signer.certificateHash), role];
    case 'development-key':
      return [3, role];
    case 'raw':
      return [signer.byte, role];
  }
}

export function encodeHeader(fields: HeaderFields): Uint8Array {
  return concat(
    u16(fields.major),
    u16(fields.minor),
    u16(fields.suite),
    short(text(fields.objectType)),
    fields.fleetId,
    fields.uniqueId,
    u64(fields.issuedAt),
    u64(fields.expiresAt),
    u64(fields.epoch),
    u64(fields.rosterVersion),
    [fields.signerList.length],
    fields.signerList.flatMap(encodeLabel),
    short(text(fields.audience)),
  );
}

export interface Slot {
  label: Label;
  signature: ArrayLike<number>;
}

/** The framing around an encoded header, with the given digest, body section and slots. */
export function frame(
  header: Uint8Array,
  digest: ArrayLike<number>,
  section: ArrayLike<number>,
  slots: Slot[],
) {
  return concat(
    long(header),
    digest,
    long(section),
    [slots.length],
    slots.flatMap(({ label, signature }) => [...encodeLabel(label), ...long(signature)]),
  );
}

export async function sha256(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  return new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', data));
}

/** A well-framed object with a correct body digest and placeholder signature bytes. */
export async function unsignedObject(fields: HeaderFields, body = new Uint8Array(0)) {
  const header = encodeHeader(fields);
  const section = concat(random(32), body);
  return frame(
    header,
    await sha256(section),
    section,
    fields.signerList.map((label) => ({ label, signature: [0x5a] })),
  );
}

// TypeScript's lib lacks WebCrypto's ML-DSA, so the fixtures describe the calls they make.
interface MlDsaSubtle {
  generateKey(
    algorithm: { name: 'ML-DSA-65' },
    extractable: true,
    keyUsages: ['sign', 'verify'],
  ): Promise<CryptoKeyPair>;
  exportKey(format: 'raw-public', key: CryptoKey): Promise<ArrayBuffer>;
  sign(
    algorithm: { name: 'ML-DSA-65'; context: BufferSource },
    key: CryptoKey,
    data: BufferSource,
  ): Promise<ArrayBuffer>;
}
const subtle = globalThis.crypto.subtle as MlDsaSubtle & SubtleCrypto;
const LABEL = new TextEncoder().encode('COMPSIG-MLDSA65-ECDSA-P256-SHA512');

function derInteger(raw: Uint8Array): number[] {
  let content = Array.from(raw);
  while (content.length > 1 && content[0] === 0) content = content.slice(1);
  if ((content[0] ?? 0) & 0x80) content = [0, ...content];
  return [0x02, content.length, ...content];
}

export interface CompositeKey {
  publicKey: Uint8Array;
  sign(message: Uint8Array<ArrayBuffer>, context: string): Promise<Uint8Array>;
}

/** A throwaway RFC 10073 MLDSA65-ECDSA-P256-SHA512 key pair. */
export async function compositeKey(): Promise<CompositeKey> {
  const mldsa = await subtle.generateKey({ name: 'ML-DSA-65' }, true, ['sign', 'verify']);
  const ecdsa = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ]);
  return {
    publicKey: concat(
      new Uint8Array(await subtle.exportKey('raw-public', mldsa.publicKey)),
      new Uint8Array(await subtle.exportKey('raw', ecdsa.publicKey)),
    ),
    async sign(message, context) {
      const representative = await messageRepresentative(message, text(context));
      const mldsaHalf = await subtle.sign(
        { name: 'ML-DSA-65', context: LABEL },
        mldsa.privateKey,
        representative,
      );
      const raw = new Uint8Array(
        await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, ecdsa.privateKey, representative),
      );
      const integers = [...derInteger(raw.subarray(0, 32)), ...derInteger(raw.subarray(32))];
      return concat(new Uint8Array(mldsaHalf), [0x30, integers.length], integers);
    },
  };
}

/** Signs the header's slots in order; `keys[i]` signs slot i. */
export async function signedObject(
  fields: HeaderFields,
  keys: CompositeKey[],
  body = new TextEncoder().encode('{"job":"build"}'),
) {
  const header = encodeHeader(fields);
  const section = concat(random(32), body);
  const digest = await sha256(section);
  const message = concat(header, digest);
  const context = `cerebryte/v${fields.major}/object/${new TextDecoder().decode(text(fields.objectType))}`;
  const slots: Slot[] = [];
  for (const [index, label] of fields.signerList.entries()) {
    const key = keys[index];
    if (!key) throw new Error(`no key for slot ${index}`);
    slots.push({ label, signature: await key.sign(message, context) });
  }
  return frame(header, digest, section, slots);
}

export class ManualClock implements VerifierClock {
  milliseconds: number;

  constructor(seconds: bigint | number) {
    this.milliseconds = Number(seconds) * 1000;
  }

  now(): number {
    return this.milliseconds;
  }
}

/** The engine's InMemoryReplayStore: held through retainUntil; pruned 120 s after it lapses. */
export class MemoryReplayStore implements ReplayStore {
  readonly entries = new Map<ReplayKey, bigint>();

  async contains(key: ReplayKey, now: bigint): Promise<boolean> {
    const held = this.entries.get(key);
    return held !== undefined && now <= held;
  }

  async insert(key: ReplayKey, retainUntil: bigint, now: bigint): Promise<boolean> {
    for (const [entry, held] of this.entries) {
      if (held < now - 120n) this.entries.delete(entry);
    }
    const held = this.entries.get(key);
    if (held !== undefined && now <= held) return false;
    this.entries.set(key, retainUntil);
    return true;
  }
}
