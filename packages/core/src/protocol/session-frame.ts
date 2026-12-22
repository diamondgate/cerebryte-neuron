// The session frame structure of the engine's docs/spec/session.md ("Frames"), as a relay needs it,
// matching its Frame(parsing:) and SessionID: the frame's structure and size bound, its 23-byte
// header, and the session id a hello names.
//
// A relay stays blind. This module never opens, decrypts or reads the encapsulation or the
// ciphertext: it checks their lengths and passes over their bytes. Everything past parsing belongs
// to the session's endpoints, which check every frame again in full: wrong_session,
// unexpected_frame_type, counter_out_of_order, invalid_encapsulation, frame_unseal_failed,
// invalid_padding and invalid_message. Nothing in a header is authenticated until an endpoint
// opens the frame, so a relay may route by it but must trust nothing else in it.
import { copyBytes, Reader, toHex } from './bytes.js';

export type SessionFrameType = 'finish' | 'request' | 'response' | 'close';

export interface SessionFrame {
  /** Always 1. */
  readonly version: number;
  readonly type: SessionFrameType;
  /** 16 opaque bytes, not a UUID: the first 16 of the hello's content hash. */
  readonly sessionId: Uint8Array;
  /** u32: the frame's number in its direction, from 0. */
  readonly counter: number;
  /** The 23-byte header exactly as received: the ciphertext's associated data. */
  readonly header: Uint8Array;
}

export class SessionFrameError extends Error {
  readonly reason: 'malformed_frame';

  constructor(reason: SessionFrameError['reason'], options?: ErrorOptions) {
    super(`session frame: ${reason}`, options);
    this.name = 'SessionFrameError';
    this.reason = reason;
  }
}

const VERSION = 1;
const HEADER_LENGTH = 23;
const SESSION_ID_LENGTH = 16;
const HELLO_HASH_LENGTH = 32;
/** The X-Wing encapsulation a finish carries. */
const ENCAPSULATION_LENGTH = 1120;
const BUCKET_LENGTH = 1024;
const TAG_LENGTH = 16;
/** 4 MiB: 4096 buckets. */
const MAXIMUM_PLAINTEXT_LENGTH = 4 << 20;
/**
 * The engine's Frame.maximumCount: a finish holding the largest plaintext, 4 195 471 bytes.
 * Exported within the package only; others ask exceedsMaximumFrameLength.
 */
export const MAXIMUM_FRAME_LENGTH =
  HEADER_LENGTH + 4 + ENCAPSULATION_LENGTH + 4 + MAXIMUM_PLAINTEXT_LENGTH + TAG_LENGTH;
const TYPES: Readonly<Record<number, SessionFrameType>> = {
  1: 'finish',
  2: 'request',
  3: 'response',
  4: 'close',
};

const malformed = () => new SessionFrameError('malformed_frame');

/**
 * Parses strictly, as the engine does: version 1, a known type, an encapsulation of exactly 1120
 * bytes on a finish and on no other frame, a ciphertext of 1 to 4096 whole 1024-byte buckets and
 * the tag, and nothing after it. Throws SessionFrameError otherwise. Every field is an independent
 * copy. Anything but a Uint8Array is a TypeError.
 */
export function parseSessionFrame(data: Uint8Array): SessionFrame {
  // No frame is longer, so an oversized input is refused before it is copied.
  if (data instanceof Uint8Array && data.length > MAXIMUM_FRAME_LENGTH) throw malformed();
  return parseFrame(copyBytes(data, 'session frame'));
}

/**
 * As parseSessionFrame, but reads `data` in place instead of copying it first, for a transport
 * that holds the only reference to a buffer it filled itself; up to a frame's largest size, a copy
 * would double what one request holds. The fields returned are still copies. Memory another thread
 * can change is a TypeError. Not exported from the package.
 */
export function parseOwnedSessionFrame(data: Uint8Array): SessionFrame {
  if (!(data instanceof Uint8Array)) throw new TypeError('session frame is not a Uint8Array');
  if (typeof SharedArrayBuffer !== 'undefined' && data.buffer instanceof SharedArrayBuffer) {
    throw new TypeError('session frame is in shared memory');
  }
  if (data.length > MAXIMUM_FRAME_LENGTH) throw malformed();
  return parseFrame(data);
}

/** Every field it returns is a copy, so `data` may be the caller's own buffer. */
function parseFrame(data: Uint8Array): SessionFrame {
  const reader = new Reader(data, malformed);
  const header = reader.bytes(HEADER_LENGTH);
  const fields = new Reader(header, malformed);
  if (fields.u16() !== VERSION) throw malformed();
  const type = TYPES[fields.u8()];
  if (!type) throw malformed();
  const sessionId = fields.bytes(SESSION_ID_LENGTH);
  const counter = fields.u32();
  if (type === 'finish' && reader.skipLong() !== ENCAPSULATION_LENGTH) throw malformed();
  if (!isCiphertextLength(reader.skipLong()) || !reader.atEnd) throw malformed();
  return { version: VERSION, type, sessionId, counter, header };
}

/**
 * Whether a frame of `length` bytes is longer than any frame can be, so a transport can refuse it
 * before reading it all. `length` must be a non-negative integer: a TypeError or RangeError
 * otherwise, so that NaN cannot pass as within the bound.
 */
export function exceedsMaximumFrameLength(length: number): boolean {
  if (typeof length !== 'number') throw new TypeError('frame length is not a number');
  if (!Number.isInteger(length) || length < 0) {
    throw new RangeError('frame length is not a non-negative integer');
  }
  return length > MAXIMUM_FRAME_LENGTH;
}

/** A session's id: a copy of the first 16 bytes of its hello's 32-byte content hash. */
export function sessionIdFromHelloHash(contentHash: Uint8Array): Uint8Array<ArrayBuffer> {
  const hash = copyBytes(contentHash, 'hello content hash');
  if (hash.length !== HELLO_HASH_LENGTH) {
    throw new RangeError(`hello content hash is not ${HELLO_HASH_LENGTH} bytes`);
  }
  return hash.slice(0, SESSION_ID_LENGTH);
}

/** A session id's one text form, for logs and keys: its 32 lowercase hex digits. */
export function sessionIdText(sessionId: Uint8Array): string {
  const id = copyBytes(sessionId, 'session id');
  if (id.length !== SESSION_ID_LENGTH) {
    throw new RangeError(`session id is not ${SESSION_ID_LENGTH} bytes`);
  }
  return toHex(id);
}

/** A padded plaintext of 1 to 4096 whole buckets, and the tag. */
function isCiphertextLength(length: number): boolean {
  const plaintext = length - TAG_LENGTH;
  return (
    plaintext >= BUCKET_LENGTH &&
    plaintext % BUCKET_LENGTH === 0 &&
    plaintext <= MAXIMUM_PLAINTEXT_LENGTH
  );
}
