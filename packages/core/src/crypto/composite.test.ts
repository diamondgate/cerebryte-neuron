import { describe, expect, it } from 'vitest';
import vector from '../../../../spec/engine/rfc10073-mldsa65-ecdsa-p256-sha512.json' with { type: 'json' };
import {
  CompositeSignatureError,
  messageRepresentative,
  verifyCompositeSignature,
} from './composite.js';

const bytes = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
const concat = (...parts: ArrayLike<number>[]) =>
  Uint8Array.from(parts.flatMap((p) => Array.from(p)));
const toggle = (data: Uint8Array, index: number) => {
  data[index] = (data[index] ?? 0) ^ 0x01;
};
const flip = (data: Uint8Array, index: number) => {
  const copy = new Uint8Array(data);
  toggle(copy, index);
  return copy;
};
const hex = (text: string) =>
  Uint8Array.from(text.match(/../g) ?? [], (pair) => parseInt(pair, 16));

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

// RFC 10073 Appendix D, as in the engine's tests: M' for M = 00..09, without and with an 8-byte ctx.
const prefixHex = '436f6d706f73697465416c676f726974686d5369676e61747572657332303235';
const labelHex = '434f4d505349472d4d4c44534136352d45434453412d503235362d534841353132';
const appendixDPreHash =
  '0f89ee1fcb7b0a4f7809d1267a029719004c5a5e5ec323a7c3523a20974f9a3f' +
  '202f56fadba4cd9e8d654ab9f2e96dc5c795ea176fa20ede8d854c342f903533';

describe('messageRepresentative', () => {
  it.each([
    ['', `${prefixHex}${labelHex}00${appendixDPreHash}`],
    ['0813061205162623', `${prefixHex}${labelHex}080813061205162623${appendixDPreHash}`],
  ])('matches RFC 10073 Appendix D for ctx %j', async (ctxHex, expected) => {
    const representative = await messageRepresentative(hex('00010203040506070809'), hex(ctxHex));
    expect(representative).toStrictEqual(hex(expected));
  });
});

// TypeScript's lib lacks WebCrypto's ML-DSA, so the test describes the calls it makes.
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

/** M' built here from the hard-coded Appendix D prefix and label, independently of composite.ts. */
async function independentRepresentative(msg: Uint8Array<ArrayBuffer>, ctx: Uint8Array) {
  const preHash = new Uint8Array(await subtle.digest('SHA-512', msg));
  return concat(hex(prefixHex), hex(labelHex), [ctx.length], ctx, preHash);
}

/** A throwaway composite key pair; ECDSA signatures come back as raw r || s. */
async function compositeSigner() {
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
    signMldsa: async (data: Uint8Array<ArrayBuffer>) =>
      new Uint8Array(
        await subtle.sign({ name: 'ML-DSA-65', context: hex(labelHex) }, mldsa.privateKey, data),
      ),
    signEcdsa: async (data: Uint8Array<ArrayBuffer>) =>
      new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, ecdsa.privateKey, data)),
  };
}
const derFromRaw = (raw: Uint8Array) =>
  derSequence(derInteger(toBigInt(raw.subarray(0, 32))), derInteger(toBigInt(raw.subarray(32))));

describe('verifyCompositeSignature with signatures made in the test', () => {
  const signer = compositeSigner();

  // len(ctx) is a full byte: contexts of 128 bytes and more must not lose its top bit.
  it.each([0, 1, 127, 128, 255])('verifies a signature over a %i-byte context', async (length) => {
    const { publicKey: key, signMldsa, signEcdsa } = await signer;
    const ctx = new Uint8Array(length).fill(0x61);
    const representative = await independentRepresentative(message, ctx);
    const sig = concat(
      await signMldsa(representative),
      derFromRaw(await signEcdsa(representative)),
    );
    expect(await verifyCompositeSignature(key, sig, message, ctx)).toBe(true);
  });

  // About 1 in 256 signatures has a top zero byte in r (or s); 4096 tries miss with p < 1e-6.
  it.each([
    ['r', 0],
    ['s', 32],
  ])('verifies an ECDSA half whose %s is 31 bytes or shorter', async (_, offset) => {
    const { publicKey: key, signMldsa, signEcdsa } = await signer;
    const representative = await independentRepresentative(message, empty);
    const mldsa = await signMldsa(representative);
    for (let attempt = 0; attempt < 4096; attempt++) {
      const raw = await signEcdsa(representative);
      if (raw[offset] === 0) {
        const sig = concat(mldsa, derFromRaw(raw));
        expect(await verifyCompositeSignature(key, sig, message, empty)).toBe(true);
        return;
      }
    }
    throw new Error('no short scalar in 4096 signatures');
  });
});

// Node's Buffer.prototype.slice returns a view, so only a real copy protects the verifier.
describe('verifyCompositeSignature with Buffers the caller changes after the call', () => {
  const NodeBuffer = (globalThis as { Buffer?: { from(data: Uint8Array): Uint8Array } }).Buffer;
  const buffer = (data: Uint8Array) => {
    if (!NodeBuffer) throw new Error('core tests run on Node, which has Buffer');
    return NodeBuffer.from(data);
  };

  it('does not verify a message changed to the signed one after the call', async () => {
    const msg = buffer(flip(message, 0));
    const result = verifyCompositeSignature(
      buffer(publicKey),
      buffer(signature),
      msg,
      buffer(empty),
    );
    toggle(msg, 0);
    expect(await result).toBe(false);
  });

  it('does not verify a context changed to the signed one after the call', async () => {
    const ctx = buffer(flip(context, 0));
    const sig = buffer(signatureWithContext);
    const result = verifyCompositeSignature(buffer(publicKey), sig, buffer(message), ctx);
    toggle(ctx, 0);
    expect(await result).toBe(false);
  });

  it('refuses a malformed DER half fixed after the call', async () => {
    const sig = buffer(signature);
    sig[MLDSA_SIGNATURE_LENGTH] = 0x31;
    const result = verifyCompositeSignature(buffer(publicKey), sig, buffer(message), buffer(empty));
    sig[MLDSA_SIGNATURE_LENGTH] = 0x30;
    expect(await rejection(result)).toBe('malformed_signature');
  });

  it('refuses an off-curve public key fixed after the call', async () => {
    const key = buffer(flip(publicKey, publicKey.length - 1));
    const result = verifyCompositeSignature(key, buffer(signature), buffer(message), buffer(empty));
    toggle(key, key.length - 1);
    expect(await rejection(result)).toBe('malformed_public_key');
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
