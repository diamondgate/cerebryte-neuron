// The generic signed-object verifier of the engine's docs/spec/signed-object.md, matching its
// SignedObjectVerifier: step 1 (structure, floors, every signature), step 2 (freshness), step 3
// (the signers in the verifier's roster), then commit to the replay store.
//
// Not yet implemented here: roster verification (its body, chain and trust-mode rules, and the
// console's presence signature), roster checkpoints, prekeys, the enrollment and session object
// rules, and the engine's checkRepeat and confirm.
import {
  CompositeSignatureError,
  hasCompositePublicKeyShape,
  verifyCompositeSignature,
} from '../crypto/composite.js';
import {
  type SignatureLabel,
  type SignatureSlot,
  type SignedObject,
  type SignedObjectHeader,
  type SignedObjectRejectionReason,
  type SignerReference,
  bytesEqual,
  concat,
  copyBytes,
  encodeSignerReference,
  isToken,
  parseSignedObject,
  sameSignerReference,
  signatureContext,
  signatureInput,
  SignedObjectRejection,
} from './signed-object.js';

/** RFC 10073 MLDSA65-ECDSA-P256-SHA512: the only suite this verifier implements. */
const SUITE_COMPOSITE_MLDSA65_ECDSA_P256 = 1;
/** Seconds, in both directions; boundaries are inclusive. */
const CLOCK_TOLERANCE = 120n;
/** 24 hours, for object types without their own maximum. */
const DEFAULT_MAXIMUM_LIFETIME = 86_400n;
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;
const UINT64_MAX = 2n ** 64n - 1n;
const UINT16_MAX = 0xffff;
const FLEET_ID_LENGTH = 16;

const encoder = new TextEncoder();
const reject = (reason: SignedObjectRejectionReason, options?: ErrorOptions) =>
  new SignedObjectRejection(reason, options);

export interface VerifierClock {
  /** Unix time in milliseconds, as Date.now() returns. The verifier floors it to whole seconds. */
  now(): number;
}

/**
 * Identifies a durable object for replay protection: lowercase hex of the header signer's wire
 * encoding followed by the unique id. Never derived from signature bytes, which are malleable.
 */
export type ReplayKey = string;

/**
 * Remembers accepted objects until they could no longer pass the freshness check. Times are whole
 * Unix seconds. A store that cannot answer throws or rejects; the verifier then refuses the object as
 * replay_store_unavailable, so replay protection fails closed. A lapsed record may be pruned only once
 * `now` is more than 120 s past its `retainUntil`, so a clock stepped back within the tolerance still
 * finds it.
 */
export interface ReplayStore {
  /** Whether `key` is held at `now`, that is, recorded with `now <= retainUntil`. */
  contains(key: ReplayKey, now: bigint): Promise<boolean>;
  /**
   * Records `key` through the whole second `retainUntil`, atomically with the check that it is not
   * held at `now`. Resolves false, recording nothing, if it is held.
   */
  insert(key: ReplayKey, retainUntil: bigint, now: bigint): Promise<boolean>;
}

export interface VerifierPolicy {
  /** 16 UUID bytes in RFC 9562 order. */
  readonly fleetId: Uint8Array;
  /** Audiences this verifier answers to, each a token. */
  readonly audiences: readonly string[] | ReadonlySet<string>;
  /** The suite floor from the verifier's roster. */
  readonly minimumSuite: number;
  /** Longest allowed expiry minus issued-at, in seconds, per object type. */
  readonly maximumLifetimes?: Iterable<readonly [objectType: string, seconds: bigint]>;
  /** For object types not in maximumLifetimes; 86400 if absent. */
  readonly defaultMaximumLifetime?: bigint;
}

export interface SignerDirectoryEntry {
  readonly identityPublicKey?: Uint8Array;
  readonly presencePublicKey?: Uint8Array;
  /** False when suspended or revoked. */
  readonly active: boolean;
  /** Unix seconds, i64; the signer is valid through this second. */
  readonly expiresAt?: bigint;
}

export interface SignerDirectoryInit {
  /** u64: the roster version the directory reflects. */
  readonly rosterVersion: bigint;
  /** Roster identities by id. */
  readonly signers: Iterable<readonly [id: string, entry: SignerDirectoryEntry]>;
  /** Present only for a verifier in development mode: the development key resolves to it. */
  readonly developmentKey?: SignerDirectoryEntry;
  /** True when the directory comes from a roster accepted under the development key. */
  readonly acceptedUnderDevelopmentKey?: boolean;
}

/**
 * The keys a verifier checks signatures with, normally from its current roster. Copied on
 * construction and immutable after it. Holds no public key twice (including an identity's presence
 * key equal to its identity key), so each signature label selects exactly one key. Every key must be
 * shaped as a composite public key; one that has the shape but does not import fails at verification.
 */
export class SignerDirectory {
  readonly rosterVersion: bigint;
  readonly acceptedUnderDevelopmentKey: boolean;
  readonly #signers = new Map<string, SignerDirectoryEntry>();
  readonly #developmentKey: SignerDirectoryEntry | undefined;

  constructor(init: SignerDirectoryInit) {
    this.rosterVersion = bigIntIn(
      init.rosterVersion,
      0n,
      UINT64_MAX,
      'signer directory: roster version',
    );
    this.acceptedUnderDevelopmentKey = init.acceptedUnderDevelopmentKey === true;
    const keys = new Set<string>();
    const distinct = (key: Uint8Array) => {
      const bytes = copyBytes(key, 'signer directory: public key');
      if (!hasCompositePublicKeyShape(bytes)) {
        throw new RangeError('signer directory: a public key is not shaped as a composite key');
      }
      const hex = toHex(bytes);
      if (keys.has(hex)) throw new Error('signer directory: a public key appears twice');
      keys.add(hex);
      return bytes;
    };
    const copy = (entry: SignerDirectoryEntry): SignerDirectoryEntry => {
      const { identityPublicKey, presencePublicKey, expiresAt } = entry;
      if (expiresAt !== undefined)
        bigIntIn(expiresAt, INT64_MIN, INT64_MAX, 'signer directory: expiry');
      return {
        active: entry.active === true,
        ...(expiresAt !== undefined && { expiresAt }),
        ...(identityPublicKey && { identityPublicKey: distinct(identityPublicKey) }),
        ...(presencePublicKey && { presencePublicKey: distinct(presencePublicKey) }),
      };
    };
    for (const [id, entry] of init.signers) {
      if (!isToken(encoder.encode(id))) throw new Error('signer directory: an id is not a token');
      if (this.#signers.has(id)) throw new Error('signer directory: an id appears twice');
      this.#signers.set(id, copy(entry));
    }
    this.#developmentKey = init.developmentKey && copy(init.developmentKey);
  }

  /** Session certificates are reserved and never resolve. */
  entry(reference: SignerReference): SignerDirectoryEntry | undefined {
    switch (reference.kind) {
      case 'roster-key':
        return this.#signers.get(reference.id);
      case 'development-key':
        return this.#developmentKey;
      case 'session-certificate':
        return undefined;
    }
  }
}

export interface CheckOptions {
  readonly expectedObjectType: string;
  readonly signers: SignerDirectory;
  /** Raise it only from vault-signed rosters, never from other objects. */
  readonly highestEpochSeen: bigint;
}

/** Passed every check but not yet recorded; only the verifier that checked it can commit it. */
export interface CheckedObject {
  readonly object: SignedObject;
  /** As VerifiedObject.acceptedUnderDevelopmentKey, for a caller that acts before committing. */
  readonly acceptedUnderDevelopmentKey: boolean;
}

/** Passed every check and recorded against replay; grant and permission evaluation come next. */
export interface VerifiedObject {
  readonly object: SignedObject;
  readonly signedBy: readonly SignatureLabel[];
  /** A signature is by the development key, or the directory is a development roster. Log it. */
  readonly acceptedUnderDevelopmentKey: boolean;
}

/** What commit needs, kept out of the caller's reach. */
interface CheckState {
  readonly encoded: Uint8Array;
  readonly replayKey: ReplayKey;
  /** expiry + 120, saturated: the last second the object passes, and the replay record's retention. */
  readonly lastFreshSecond: bigint;
  /** The earliest expiry among the signers, if any has one. */
  readonly signersExpireAt: bigint | undefined;
  readonly acceptedUnderDevelopmentKey: boolean;
}

/**
 * Verifies in the engine's order and stops at the first failure, rejecting with a
 * SignedObjectRejection. Only an object that passes everything is recorded against replay, so one
 * refused as roster_stale is accepted once the verifier has the newer roster.
 *
 * Any thrown error that is not a SignedObjectRejection still means the object is refused, and nothing
 * is recorded for it. Such errors are faults of the caller or the setup, not of the object: an input
 * of the wrong type or range (TypeError, RangeError), a directory key that does not import, or a
 * runtime without ML-DSA (CompositeSignatureError).
 */
export class SignedObjectVerifier {
  readonly #fleetId: Uint8Array;
  readonly #audiences: ReadonlySet<string>;
  readonly #minimumSuite: number;
  readonly #maximumLifetimes: ReadonlyMap<string, bigint>;
  readonly #defaultMaximumLifetime: bigint;
  readonly #clock: VerifierClock;
  readonly #replayStore: ReplayStore;
  readonly #checked = new WeakMap<CheckedObject, CheckState>();

  constructor(policy: VerifierPolicy, clock: VerifierClock, replayStore: ReplayStore) {
    this.#fleetId = copyBytes(policy.fleetId, 'verifier policy: fleet id');
    if (this.#fleetId.length !== FLEET_ID_LENGTH) {
      throw new RangeError('verifier policy: fleet id is not 16 bytes');
    }
    const { audiences } = policy;
    // A string is iterable too, and would become a set of its characters.
    if (typeof audiences === 'string') {
      throw new TypeError('verifier policy: audiences is a string, not a list of them');
    }
    this.#audiences = new Set(
      Array.from(audiences, (audience) => {
        if (typeof audience !== 'string') {
          throw new TypeError('verifier policy: an audience is not a string');
        }
        if (!isToken(encoder.encode(audience))) {
          throw new RangeError('verifier policy: an audience is not a token');
        }
        return audience;
      }),
    );
    const { minimumSuite } = policy;
    if (typeof minimumSuite !== 'number') {
      throw new TypeError('verifier policy: minimum suite is not a number');
    }
    if (!Number.isInteger(minimumSuite) || minimumSuite < 0 || minimumSuite > UINT16_MAX) {
      throw new RangeError('verifier policy: minimum suite is not a u16');
    }
    this.#minimumSuite = minimumSuite;
    const lifetime = (seconds: unknown) =>
      bigIntIn(seconds, 0n, undefined, 'verifier policy: maximum lifetime');
    this.#maximumLifetimes = new Map(
      Array.from(policy.maximumLifetimes ?? [], ([objectType, seconds]) => {
        if (typeof objectType !== 'string') {
          throw new TypeError('verifier policy: an object type is not a string');
        }
        return [objectType, lifetime(seconds)];
      }),
    );
    this.#defaultMaximumLifetime = lifetime(
      policy.defaultMaximumLifetime ?? DEFAULT_MAXIMUM_LIFETIME,
    );
    this.#clock = clock;
    this.#replayStore = replayStore;
  }

  /** check, then commit. */
  async verify(encoded: Uint8Array, options: CheckOptions): Promise<VerifiedObject> {
    return this.commit(await this.check(encoded, options));
  }

  /** Every check, recording nothing. */
  async check(encoded: Uint8Array, options: CheckOptions): Promise<CheckedObject> {
    // Copied before the first await, so the bytes checked are the bytes committed.
    const bytes = copyBytes(encoded, 'check: encoded object');
    const { expectedObjectType, signers } = options;
    if (!(signers instanceof SignerDirectory)) {
      throw new TypeError('check: signers is not a SignerDirectory');
    }
    const highestEpochSeen = bigIntIn(
      options.highestEpochSeen,
      0n,
      UINT64_MAX,
      'check: highest epoch seen',
    );
    const object = parseSignedObject(bytes);
    const { header } = object;
    const now = wholeSeconds(this.#clock.now());

    // Step 1. Parsing has checked the structure, the version floor and the signer list.
    if (header.suite !== SUITE_COMPOSITE_MLDSA65_ECDSA_P256) throw reject('unknown_suite');
    if (header.suite < this.#minimumSuite) throw reject('suite_below_floor');
    if (header.objectType !== expectedObjectType) throw reject('unexpected_object_type');
    if (header.presenceSigner && !sameSignerReference(header.presenceSigner, header.signer)) {
      throw reject('presence_signer_mismatch');
    }
    // Every slot resolves before any signature is checked, as in the engine.
    const resolved = object.signatures.map((slot) => ({ slot, ...resolve(slot, header, signers) }));
    const message = signatureInput(object);
    const context = encoder.encode(signatureContext(header));
    for (const { slot, key } of resolved) {
      if (!(await signatureVerifies(key, slot.signature, message, context))) {
        throw reject('invalid_signature');
      }
    }
    const section = concat(object.salt, object.body);
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', section));
    if (!bytesEqual(digest, object.bodyDigest)) throw reject('body_digest_mismatch');

    // Step 2.
    const replayKey = toHex(concat(encodeSignerReference(header.signer), header.uniqueId));
    if (!bytesEqual(header.fleetId, this.#fleetId)) throw reject('wrong_fleet');
    if (!this.#audiences.has(header.audience)) throw reject('wrong_audience');
    if (header.epoch < highestEpochSeen) throw reject('stale_epoch');
    // Exact, so no overflow; a lifetime beyond i64 is refused as the engine's overflow check does.
    const lifetime = header.expiresAt - header.issuedAt;
    const maximum = this.#maximumLifetimes.get(header.objectType) ?? this.#defaultMaximumLifetime;
    if (lifetime > INT64_MAX || lifetime > maximum) throw reject('lifetime_too_long');
    if (header.issuedAt > plusTolerance(now)) throw reject('not_yet_valid');
    const lastFreshSecond = plusTolerance(header.expiresAt);
    if (now > lastFreshSecond) throw reject('expired');
    if (await replayStoreCall(() => this.#replayStore.contains(replayKey, now))) {
      throw reject('replayed');
    }

    // Step 3.
    if (header.rosterVersion > signers.rosterVersion) throw reject('roster_stale');
    for (const { entry } of resolved) {
      if (!entry.active) throw reject('signer_not_active');
      if (entry.expiresAt !== undefined && now > entry.expiresAt) throw reject('signer_expired');
    }

    const expiries = resolved.flatMap(({ entry }) =>
      entry.expiresAt === undefined ? [] : [entry.expiresAt],
    );
    const acceptedUnderDevelopmentKey =
      signers.acceptedUnderDevelopmentKey ||
      object.signatures.some((slot) => slot.signer.kind === 'development-key');
    const checked: CheckedObject = Object.freeze({
      object: parseSignedObject(bytes),
      acceptedUnderDevelopmentKey,
    });
    this.#checked.set(checked, {
      encoded: bytes,
      replayKey,
      lastFreshSecond,
      signersExpireAt: expiries.reduce<bigint | undefined>(
        (earliest, expiry) => (earliest === undefined || expiry < earliest ? expiry : earliest),
        undefined,
      ),
      acceptedUnderDevelopmentKey,
    });
    return checked;
  }

  /**
   * Records a checked object against replay, atomically; a copy committed first makes this one
   * replayed. Re-reads the clock, since time passes between check and commit: the object is expired
   * after expiry + 120, and a signer after its own expiry.
   */
  async commit(checked: CheckedObject): Promise<VerifiedObject> {
    const state = this.#checked.get(checked);
    if (!state) throw reject('checked_by_another_verifier');
    const now = wholeSeconds(this.#clock.now());
    if (now > state.lastFreshSecond) throw reject('expired');
    if (state.signersExpireAt !== undefined && now > state.signersExpireAt) {
      throw reject('signer_expired');
    }
    if (
      !(await replayStoreCall(() =>
        this.#replayStore.insert(state.replayKey, state.lastFreshSecond, now),
      ))
    ) {
      throw reject('replayed');
    }
    const object = parseSignedObject(state.encoded);
    return Object.freeze({
      object,
      signedBy: object.signatures.map(({ signer, role }) => ({ signer, role })),
      acceptedUnderDevelopmentKey: state.acceptedUnderDevelopmentKey,
    });
  }
}

interface Resolved {
  readonly key: Uint8Array;
  readonly entry: SignerDirectoryEntry;
}

/**
 * The key a slot's label selects. A signer or key missing from a roster older than the one the
 * header names is roster_stale, so the caller fetches the newer roster (rate-limited: anyone can
 * cause it, before any signature is checked).
 */
function resolve(
  slot: SignatureSlot,
  header: SignedObjectHeader,
  signers: SignerDirectory,
): Resolved {
  const missing = () =>
    reject(header.rosterVersion > signers.rosterVersion ? 'roster_stale' : 'unknown_signer');
  const entry = signers.entry(slot.signer);
  if (entry) {
    const key = slot.role === 'identity' ? entry.identityPublicKey : entry.presencePublicKey;
    if (!key) throw missing();
    return { key, entry };
  }
  switch (slot.signer.kind) {
    case 'session-certificate':
      throw reject('unsupported_signer_reference');
    case 'development-key':
      throw reject('development_signer_not_accepted');
    case 'roster-key':
      throw missing();
  }
}

/** A malformed signature encoding is an invalid signature; anything else is not the object's fault. */
async function signatureVerifies(
  key: Uint8Array,
  signature: Uint8Array,
  message: Uint8Array,
  context: Uint8Array,
): Promise<boolean> {
  try {
    return await verifyCompositeSignature(key, signature, message, context);
  } catch (error) {
    if (error instanceof CompositeSignatureError && error.reason === 'malformed_signature') {
      return false;
    }
    throw error;
  }
}

/** Fails closed: an error, or an answer that is not a boolean, is replay_store_unavailable. */
async function replayStoreCall(call: () => Promise<boolean>): Promise<boolean> {
  let answer: unknown;
  try {
    answer = await call();
  } catch (cause) {
    throw reject('replay_store_unavailable', { cause });
  }
  if (typeof answer !== 'boolean') throw reject('replay_store_unavailable');
  return answer;
}

/**
 * A bigint in [minimum, maximum]. Anything else is the caller's fault, not the object's, so it throws
 * a TypeError or RangeError instead of applying no limit.
 */
function bigIntIn(
  value: unknown,
  minimum: bigint,
  maximum: bigint | undefined,
  name: string,
): bigint {
  if (typeof value !== 'bigint') throw new TypeError(`${name} is not a bigint`);
  if (value < minimum || (maximum !== undefined && value > maximum)) {
    throw new RangeError(`${name} is out of range`);
  }
  return value;
}

/**
 * Milliseconds floored to whole Unix seconds, exactly, saturating outside i64. A NaN clock reads as
 * the earliest time, so nothing is yet valid.
 */
function wholeSeconds(milliseconds: number): bigint {
  if (!Number.isFinite(milliseconds)) return milliseconds === Infinity ? INT64_MAX : INT64_MIN;
  const ms = BigInt(Math.floor(milliseconds));
  const seconds = ms / 1000n - (ms % 1000n < 0n ? 1n : 0n);
  return seconds > INT64_MAX ? INT64_MAX : seconds < INT64_MIN ? INT64_MIN : seconds;
}

/** Adds the clock tolerance, saturating at the i64 maximum as the engine does. */
function plusTolerance(seconds: bigint): bigint {
  const sum = seconds + CLOCK_TOLERANCE;
  return sum > INT64_MAX ? INT64_MAX : sum;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}
