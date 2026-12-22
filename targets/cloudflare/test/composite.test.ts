// The RFC 10073 vector cases from packages/core, run inside workerd with webcrypto_modern_algorithms.
import { CompositeSignatureError, verifyCompositeSignature } from '@cerebryte-neuron/core';
import { describe, expect, it } from 'vitest';
import vector from '../../../spec/engine/rfc10073-mldsa65-ecdsa-p256-sha512.json' with { type: 'json' };

const bytes = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
const concat = (...parts: ArrayLike<number>[]) =>
  Uint8Array.from(parts.flatMap((p) => Array.from(p)));

const message = bytes(vector.m);
const context = bytes(vector.ctx);
const publicKey = bytes(vector.pk);
const signature = bytes(vector.s);
const signatureWithContext = bytes(vector.sWithContext);
const empty = new Uint8Array(0);

const mldsaHalf = (sig: Uint8Array) => sig.subarray(0, 3309);
const ecdsaHalf = (sig: Uint8Array) => sig.subarray(3309);

// secp256r1 field prime p, group order n and curve coefficient b (SEC 2 §2.4.2).
const P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;

const toBigInt = (data: ArrayLike<number>) =>
  Array.from(data).reduce((acc, byte) => (acc << 8n) | BigInt(byte), 0n);
const fixed32 = (value: bigint) =>
  Uint8Array.from(value.toString(16).padStart(64, '0').match(/../g) ?? [], (h) => parseInt(h, 16));

function derInteger(value: bigint): number[] {
  let content = Array.from(fixed32(value));
  while (content.length > 1 && content[0] === 0) content = content.slice(1);
  if ((content[0] ?? 0) & 0x80) content = [0, ...content];
  return [0x02, content.length, ...content];
}
const derSequence = (...parts: number[][]) => [0x30, parts.flat().length, ...parts.flat()];

function scalars(der: Uint8Array): { r: bigint; s: bigint } {
  const rLength = der[3] ?? 0;
  return { r: toBigInt(der.subarray(4, 4 + rLength)), s: toBigInt(der.subarray(4 + rLength + 2)) };
}

describe('verifyCompositeSignature in workerd', () => {
  const { r, s } = scalars(ecdsaHalf(signature));
  const withEcdsa = (rValue: bigint, sValue: bigint) =>
    concat(mldsaHalf(signature), derSequence(derInteger(rValue), derInteger(sValue)));

  it('verifies s over an empty context', async () => {
    expect(await verifyCompositeSignature(publicKey, signature, message, empty)).toBe(true);
  });

  it('verifies sWithContext over ctx, although its ECDSA half is high-S', async () => {
    expect(2n * scalars(ecdsaHalf(signatureWithContext)).s > N).toBe(true);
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

  it('verifies the high-S mirror (r, n - s) of s', async () => {
    expect(2n * (N - s) > N).toBe(true);
    expect(await verifyCompositeSignature(publicKey, withEcdsa(r, N - s), message, empty)).toBe(
      true,
    );
  });

  it.each([
    ['r = 0', 0n, s],
    ['s = 0', r, 0n],
    ['r = n', N, s],
    ['s = n', r, N],
  ])('returns false for the well-formed out-of-range scalar %s', async (_, rValue, sValue) => {
    expect(
      await verifyCompositeSignature(publicKey, withEcdsa(rValue, sValue), message, empty),
    ).toBe(false);
  });

  it('refuses a point whose x coordinate is x + p, but imports the canonical point', async () => {
    const { x, y } = pointWithSmallX();
    const mldsaKey = publicKey.subarray(0, 1952);
    const canonical = concat(mldsaKey, [0x04], fixed32(x), fixed32(y));
    const shifted = concat(mldsaKey, [0x04], fixed32(x + P), fixed32(y));
    expect(await verifyCompositeSignature(canonical, signature, message, empty)).toBe(false);
    const error = await verifyCompositeSignature(shifted, signature, message, empty).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(CompositeSignatureError);
    expect((error as CompositeSignatureError).reason).toBe('malformed_public_key');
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
