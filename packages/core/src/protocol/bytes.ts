// Byte helpers shared by the protocol parsers: an input copy, a bounds-checked big-endian reader and
// lowercase hex.

/** A copy of `data`, which must be a Uint8Array (a Buffer is one). */
export function copyBytes(data: Uint8Array, name: string): Uint8Array<ArrayBuffer> {
  if (!(data instanceof Uint8Array)) throw new TypeError(`${name} is not a Uint8Array`);
  return new Uint8Array(data);
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Big-endian reads that throw the parser's own error when the input runs out. Every length is
 * checked against what remains before anything is copied, so an untrusted length never sizes an
 * allocation.
 */
export class Reader {
  readonly #bytes: Uint8Array;
  readonly #malformed: () => Error;
  #offset = 0;

  constructor(bytes: Uint8Array, malformed: () => Error) {
    this.#bytes = bytes;
    this.#malformed = malformed;
  }

  get atEnd(): boolean {
    return this.#offset === this.#bytes.length;
  }

  /** A copy of the next `count` bytes. */
  bytes(count: number): Uint8Array<ArrayBuffer> {
    if (count > this.#bytes.length - this.#offset) throw this.#malformed();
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

  #unsigned(size: number): bigint {
    return this.bytes(size).reduce((value, byte) => (value << 8n) | BigInt(byte), 0n);
  }
}
