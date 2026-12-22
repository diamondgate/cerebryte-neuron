// RFC 10073 MLDSA65-ECDSA-P256-SHA512 composite signature verification, matching the engine's
// CompositePublicKey: both halves must verify, encodings must be canonical, high-S is accepted.
// Signatures are therefore malleable: never use signature bytes as, or hash them into, an identifier.

const encoder = new TextEncoder();
/** RFC 10073 §2.2. */
const PREFIX = encoder.encode('CompositeAlgorithmSignatures2025');
/** Bound into M' and also passed to ML-DSA as its own context (RFC 10073 §3.2, steps 2 and 4). */
const LABEL = encoder.encode('COMPSIG-MLDSA65-ECDSA-P256-SHA512');
/** len(ctx) is a single byte. */
const MAX_CONTEXT_LENGTH = 255;
const MLDSA_PUBLIC_KEY_LENGTH = 1952;
const MLDSA_SIGNATURE_LENGTH = 3309;
/** Uncompressed X9.62 point: 0x04 || x || y. */
const ECDSA_PUBLIC_KEY_LENGTH = 65;
const P256_SCALAR_LENGTH = 32;

export class CompositeSignatureError extends Error {
  readonly reason: 'context_too_long' | 'malformed_public_key' | 'malformed_signature';

  constructor(reason: CompositeSignatureError['reason'], options?: ErrorOptions) {
    super(`composite signature: ${reason}`, options);
    this.name = 'CompositeSignatureError';
    this.reason = reason;
  }
}

// TypeScript's lib predates WebCrypto's modern algorithms: no 'raw-public' format, no ML-DSA context.
interface ModernSubtleCrypto {
  importKey(
    format: 'raw-public',
    keyData: BufferSource,
    algorithm: { name: 'ML-DSA-65' },
    extractable: false,
    keyUsages: ['verify'],
  ): Promise<CryptoKey>;
  verify(
    algorithm: { name: 'ML-DSA-65'; context: BufferSource },
    key: CryptoKey,
    signature: BufferSource,
    data: BufferSource,
  ): Promise<boolean>;
}

/**
 * Verifies an RFC 10073 MLDSA65-ECDSA-P256-SHA512 signature over `message` bound to `context`.
 * Throws CompositeSignatureError for malformed input, checked in the engine's order: public key,
 * context, signature encoding. Resolves true only if both halves verify.
 */
export async function verifyCompositeSignature(
  publicKey: Uint8Array,
  signature: Uint8Array,
  message: Uint8Array,
  context: Uint8Array,
): Promise<boolean> {
  // Copies, so the bytes checked are the bytes verified even if the caller reuses its buffers.
  // Not slice(): Node's Buffer.prototype.slice returns a view.
  const key = new Uint8Array(publicKey);
  const sig = new Uint8Array(signature);
  const ctx = new Uint8Array(context);
  const msg = new Uint8Array(message);
  const subtle = globalThis.crypto.subtle as SubtleCrypto & ModernSubtleCrypto;

  if (!hasCompositePublicKeyShape(key)) {
    throw new CompositeSignatureError('malformed_public_key');
  }
  let mldsaKey: CryptoKey;
  let ecdsaKey: CryptoKey;
  try {
    mldsaKey = await subtle.importKey(
      'raw-public',
      key.subarray(0, MLDSA_PUBLIC_KEY_LENGTH),
      { name: 'ML-DSA-65' },
      false,
      ['verify'],
    );
    ecdsaKey = await subtle.importKey(
      'raw',
      key.subarray(MLDSA_PUBLIC_KEY_LENGTH),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
  } catch (cause) {
    throw new CompositeSignatureError('malformed_public_key', { cause });
  }

  const representative = await messageRepresentative(msg, ctx);

  if (sig.length < MLDSA_SIGNATURE_LENGTH) {
    throw new CompositeSignatureError('malformed_signature');
  }
  const mldsaSignature = sig.subarray(0, MLDSA_SIGNATURE_LENGTH);
  const ecdsaSignature = rawFromCanonicalDer(sig.subarray(MLDSA_SIGNATURE_LENGTH));

  return (
    (await subtle.verify(
      { name: 'ML-DSA-65', context: LABEL },
      mldsaKey,
      mldsaSignature,
      representative,
    )) &&
    // ecdsa-with-SHA256: WebCrypto hashes M' with SHA-256 and takes the raw r || s form.
    (await subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      ecdsaKey,
      ecdsaSignature,
      representative,
    ))
  );
}

/**
 * Whether `key` is shaped as a composite public key: an ML-DSA-65 key, then an uncompressed P-256
 * point. Whether each half imports (the point is on the curve, say) is left to verification.
 */
export function hasCompositePublicKeyShape(key: Uint8Array): boolean {
  return (
    key.length === MLDSA_PUBLIC_KEY_LENGTH + ECDSA_PUBLIC_KEY_LENGTH &&
    key[MLDSA_PUBLIC_KEY_LENGTH] === 0x04
  );
}

/**
 * M' := Prefix || Label || len(ctx) || ctx || SHA-512(M) (RFC 10073 §2.2). Exported for tests only;
 * not part of the package API.
 */
export async function messageRepresentative(
  message: Uint8Array<ArrayBuffer>,
  context: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  if (context.length > MAX_CONTEXT_LENGTH) {
    throw new CompositeSignatureError('context_too_long');
  }
  const preHash = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-512', message));
  return new Uint8Array([...PREFIX, ...LABEL, context.length, ...context, ...preHash]);
}

/**
 * Converts `SEQUENCE { INTEGER r, INTEGER s }` to r || s, accepting only the minimal DER encoding,
 * that is, exactly the bytes that re-encoding (r, s) would produce. Range is left to ECDSA itself.
 */
function rawFromCanonicalDer(der: Uint8Array): Uint8Array<ArrayBuffer> {
  // Short-form length only. A long-form byte (0x80 or more) that happens to equal the remaining
  // length still fails below: two integers of at most 35 bytes each cannot fill 128 bytes.
  if (der[0] !== 0x30 || der[1] !== der.length - 2) {
    throw new CompositeSignatureError('malformed_signature');
  }
  const raw = new Uint8Array(2 * P256_SCALAR_LENGTH);
  let offset = 2;
  for (const target of [0, P256_SCALAR_LENGTH]) {
    const length = der[offset + 1] ?? 0;
    const content = der.subarray(offset + 2, offset + 2 + length);
    const [first = 0, second = 0] = content;
    if (
      der[offset] !== 0x02 ||
      length === 0 ||
      content.length !== length ||
      first & 0x80 || // negative
      (first === 0 && length > 1 && !(second & 0x80)) || // redundant leading zero
      length - (first === 0 ? 1 : 0) > P256_SCALAR_LENGTH // 2^256 or more
    ) {
      throw new CompositeSignatureError('malformed_signature');
    }
    const magnitude = first === 0 && length > 1 ? content.subarray(1) : content;
    raw.set(magnitude, target + P256_SCALAR_LENGTH - magnitude.length);
    offset += 2 + length;
  }
  if (offset !== der.length) {
    throw new CompositeSignatureError('malformed_signature');
  }
  return raw;
}
