import { describe, expect, it } from 'vitest';
import vector from '../../../../spec/engine/rfc10073-mldsa65-ecdsa-p256-sha512.json' with { type: 'json' };
import { CompositeSignatureError, verifyCompositeSignature } from './composite.js';

const bytes = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
const concat = (...parts: ArrayLike<number>[]) =>
  Uint8Array.from(parts.flatMap((p) => Array.from(p)));
const flip = (data: Uint8Array, index: number) => {
  const copy = data.slice();
  copy[index] = (copy[index] ?? 0) ^ 0x01;
  return copy;
};

const message = bytes(vector.m);
const context = bytes(vector.ctx);
const publicKey = bytes(vector.pk);
const signature = bytes(vector.s);
const signatureWithContext = bytes(vector.sWithContext);
const empty = new Uint8Array(0);

const MLDSA_SIGNATURE_LENGTH = 3309;
const MLDSA_PUBLIC_KEY_LENGTH = 1952;
const mldsaHalf = (sig: Uint8Array) => sig.subarray(0, MLDSA_SIGNATURE_LENGTH);
const ecdsaHalf = (sig: Uint8Array) => sig.subarray(MLDSA_SIGNATURE_LENGTH);
const withEcdsa = (sig: Uint8Array, der: ArrayLike<number>) => concat(mldsaHalf(sig), der);

// secp256r1 field prime p and group order n (SEC 2 §2.4.2).
const P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;

const toBigInt = (data: ArrayLike<number>) =>
  Array.from(data).reduce((acc, byte) => (acc << 8n) | BigInt(byte), 0n);
const fixed32 = (value: bigint) =>
  Uint8Array.from(value.toString(16).padStart(64, '0').match(/../g) ?? [], (h) => parseInt(h, 16));

/** Minimal DER INTEGER for a non-negative value. */
function derInteger(value: bigint): number[] {
  let content = Array.from(fixed32(value));
  while (content.length > 1 && content[0] === 0) content = content.slice(1);
  if ((content[0] ?? 0) & 0x80) content = [0, ...content];
  return [0x02, content.length, ...content];
}
const derSequence = (...parts: number[][]) => [0x30, parts.flat().length, ...parts.flat()];

/** (r, s) from a canonical ECDSA-Sig-Value. */
function scalars(der: Uint8Array): { r: bigint; s: bigint; rContent: Uint8Array } {
  const rLength = der[3] ?? 0;
  const rContent = der.subarray(4, 4 + rLength);
  const s = der.subarray(4 + rLength + 2);
  return { r: toBigInt(rContent), s: toBigInt(s), rContent };
}

const isHighS = (sig: Uint8Array) => 2n * scalars(ecdsaHalf(sig)).s > N;

async function rejection(promise: Promise<boolean>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof CompositeSignatureError) return error.reason;
    throw error;
  }
  throw new Error('expected a CompositeSignatureError');
}

describe('verifyCompositeSignature with the RFC 10073 Appendix E vector', () => {
  it('verifies s over an empty context', async () => {
    expect(await verifyCompositeSignature(publicKey, signature, message, empty)).toBe(true);
  });

  it('verifies sWithContext over ctx, although its ECDSA half is high-S', async () => {
    expect(isHighS(signatureWithContext)).toBe(true);
    expect(await verifyCompositeSignature(publicKey, signatureWithContext, message, context)).toBe(
      true,
    );
  });

  it("refuses each signature under the other's context", async () => {
    expect(await verifyCompositeSignature(publicKey, signature, message, context)).toBe(false);
    expect(await verifyCompositeSignature(publicKey, signatureWithContext, message, empty)).toBe(
      false,
    );
  });

  // Signatures are malleable, so their bytes must never be used as identifiers.
  it('verifies the high-S mirror (r, n - s) of s', async () => {
    const { r, s } = scalars(ecdsaHalf(signature));
    const mirrored = withEcdsa(signature, derSequence(derInteger(r), derInteger(N - s)));
    expect(mirrored).not.toStrictEqual(signature);
    expect(isHighS(mirrored)).not.toBe(isHighS(signature));
    expect(await verifyCompositeSignature(publicKey, mirrored, message, empty)).toBe(true);
  });
});

describe('verifyCompositeSignature with tampered input', () => {
  it('refuses a flipped byte in the ML-DSA half', async () => {
    const tampered = flip(signature, 100);
    expect(await verifyCompositeSignature(publicKey, tampered, message, empty)).toBe(false);
  });

  it('refuses a flipped byte inside r that keeps the DER canonical', async () => {
    const { s, rContent } = scalars(ecdsaHalf(signature));
    const r = toBigInt(flip(rContent, 10));
    const der = derSequence(derInteger(r), derInteger(s));
    expect(der).toStrictEqual(Array.from(flip(ecdsaHalf(signature), 4 + 10)));
    expect(
      await verifyCompositeSignature(publicKey, withEcdsa(signature, der), message, empty),
    ).toBe(false);
  });

  it('refuses a flipped message byte', async () => {
    expect(await verifyCompositeSignature(publicKey, signature, flip(message, 0), empty)).toBe(
      false,
    );
  });
});

describe('verifyCompositeSignature with malformed input', () => {
  const mldsaKey = publicKey.subarray(0, MLDSA_PUBLIC_KEY_LENGTH);

  it.each([
    ['one byte short', publicKey.subarray(0, -1)],
    ['one byte long', concat(publicKey, [0])],
    ['empty', empty],
    ['a compressed point prefix 0x02', concat(mldsaKey, [0x02], publicKey.subarray(-64))],
    ['a hybrid point prefix 0x06', concat(mldsaKey, [0x06], publicKey.subarray(-64))],
    ['a point off the curve', flip(publicKey, publicKey.length - 1)],
  ])('refuses a public key that is %s', async (_, key) => {
    expect(await rejection(verifyCompositeSignature(key, signature, message, empty))).toBe(
      'malformed_public_key',
    );
  });

  it('refuses a point whose x coordinate is x + p, but imports the canonical point', async () => {
    const { x, y } = pointWithSmallX();
    const canonical = concat(mldsaKey, [0x04], fixed32(x), fixed32(y));
    const shifted = concat(mldsaKey, [0x04], fixed32(x + P), fixed32(y));
    expect(await verifyCompositeSignature(canonical, signature, message, empty)).toBe(false);
    expect(await rejection(verifyCompositeSignature(shifted, signature, message, empty))).toBe(
      'malformed_public_key',
    );
  });

  const der = ecdsaHalf(signature);
  const { r, s } = scalars(der);
  const rInt = derInteger(r);
  const sInt = derInteger(s);
  const content = [...rInt, ...sInt];

  it.each([
    ['empty', empty],
    ['only the ML-DSA half', mldsaHalf(signature)],
    ['shorter than the smallest DER ECDSA half', signature.subarray(0, MLDSA_SIGNATURE_LENGTH + 7)],
    ['missing its last byte', signature.subarray(0, -1)],
    ['missing its first byte', signature.subarray(1)],
    ['followed by a trailing byte', concat(signature, [0])],
  ])('refuses a signature that is %s', async (_, sig) => {
    expect(await rejection(verifyCompositeSignature(publicKey, sig, message, empty))).toBe(
      'malformed_signature',
    );
  });

  it.each([
    ['a long-form sequence length', [0x30, 0x81, content.length, ...content]],
    ['a wrong outer tag', [0x31, content.length, ...content]],
    ['a wrong integer tag', derSequence([0x03, ...rInt.slice(1)], sInt)],
    ['a negative r', derSequence([0x02, 0x01, 0xff], sInt)],
    [
      'a non-minimal leading zero on r',
      derSequence([0x02, rInt.length - 1, 0x00, ...rInt.slice(2)], sInt),
    ],
    ['a non-minimal zero', derSequence([0x02, 0x02, 0x00, 0x00], sInt)],
    ['an empty integer', derSequence([0x02, 0x00], sInt)],
    ['an r of 2^256', derSequence([0x02, 0x21, 0x01, ...new Array<number>(32).fill(0)], sInt)],
    ['a P-384-sized r', derSequence(derInteger(2n ** 383n + 1n), sInt)],
    ['a sequence length one too long', [0x30, content.length + 1, ...content]],
    ['a trailing byte inside the sequence', [0x30, content.length + 1, ...content, 0x00]],
  ])('refuses an ECDSA half with %s', async (_, ecdsa) => {
    expect(
      await rejection(
        verifyCompositeSignature(publicKey, withEcdsa(signature, ecdsa), message, empty),
      ),
    ).toBe('malformed_signature');
  });

  it('refuses a context of 256 bytes, and accepts 255', async () => {
    expect(
      await rejection(verifyCompositeSignature(publicKey, signature, message, new Uint8Array(256))),
    ).toBe('context_too_long');
    expect(await verifyCompositeSignature(publicKey, signature, message, new Uint8Array(255))).toBe(
      false,
    );
  });
});

// Canonical DER of a scalar outside [1, n - 1] is well formed; the ECDSA check refuses it.
describe('verifyCompositeSignature with well-formed out-of-range scalars', () => {
  const { r, s } = scalars(ecdsaHalf(signature));

  it.each([
    ['r = 0', 0n, s],
    ['s = 0', r, 0n],
    ['r = n', N, s],
    ['s = n', r, N],
  ])('returns false for %s', async (_, rValue, sValue) => {
    const ecdsa = derSequence(derInteger(rValue), derInteger(sValue));
    expect(
      await verifyCompositeSignature(publicKey, withEcdsa(signature, ecdsa), message, empty),
    ).toBe(false);
  });
});

// Engine order: public key, then context, then signature encoding, then verification.
describe('verifyCompositeSignature with several faults', () => {
  const longContext = new Uint8Array(256);
  const badSignature = signature.subarray(0, -1);

  it('reports a malformed public key first', async () => {
    const shortKey = publicKey.subarray(0, -1);
    const offCurve = flip(publicKey, publicKey.length - 1);
    for (const key of [shortKey, offCurve]) {
      expect(
        await rejection(verifyCompositeSignature(key, badSignature, message, longContext)),
      ).toBe('malformed_public_key');
    }
  });

  it('reports a long context before a malformed signature', async () => {
    expect(
      await rejection(verifyCompositeSignature(publicKey, badSignature, message, longContext)),
    ).toBe('context_too_long');
  });
});

/** The P-256 point with the smallest x, so x + p still fits in 32 bytes. p ≡ 3 (mod 4). */
function pointWithSmallX(): { x: bigint; y: bigint } {
  const power = (base: bigint, exponent: bigint) => {
    let result = 1n;
    for (let b = base % P, e = exponent; e > 0n; e >>= 1n, b = (b * b) % P) {
      if (e & 1n) result = (result * b) % P;
    }
    return result;
  };
  for (let x = 0n; ; x++) {
    const rhs = (((x * x * x - 3n * x + B) % P) + P) % P;
    const y = power(rhs, (P + 1n) / 4n);
    if ((y * y) % P === rhs) return { x, y };
  }
}
