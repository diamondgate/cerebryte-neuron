import { describe, expect, it, vi } from 'vitest';
import vector from '../../../../spec/engine/session.json' with { type: 'json' };
import {
  exceedsMaximumFrameLength,
  parseOwnedSessionFrame,
  parseSessionFrame,
  SessionFrameError,
  sessionIdFromHelloHash,
  sessionIdText,
} from './session-frame.js';
import { contentHash, parseSignedObject } from './signed-object.js';

// Sizes from the engine's docs/spec/session.md, "Frames", written out rather than imported.
const BUCKET = 1024;
const TAG = 16;
const ENCAPSULATION = 1120;
const MAXIMUM_FRAME = 4_195_471;

const objects: Record<string, string> = vector.objects;
const bytes = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
const hex = (data: Uint8Array) =>
  Array.from(data, (byte) => byte.toString(16).padStart(2, '0')).join('');
const object = (name: string) => {
  const encoded = objects[name];
  if (encoded === undefined) throw new Error(`no object named ${name}`);
  return bytes(encoded);
};

/** Concatenates with set(), so multi-megabyte frames stay cheap to build. */
function join(...parts: ArrayLike<number>[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}
const u16 = (value: number) => [value >> 8, value & 0xff];
const u32 = (value: number) => [
  value >>> 24,
  (value >>> 16) & 0xff,
  (value >>> 8) & 0xff,
  value & 0xff,
];
const long = (data: Uint8Array) => join(u32(data.length), data);

const SESSION = Uint8Array.from({ length: 16 }, (_, index) => 0xa0 + index);

interface FrameFields {
  version: number;
  type: number;
  sessionId: Uint8Array;
  counter: number;
  /** Written as long(encapsulation) when present, whatever the type. */
  encapsulation: Uint8Array | undefined;
  ciphertextLength: number;
}

function encodeFrame(overrides: Partial<FrameFields> = {}): Uint8Array {
  const fields: FrameFields = {
    version: 1,
    type: 2,
    sessionId: SESSION,
    counter: 7,
    encapsulation: undefined,
    ciphertextLength: BUCKET + TAG,
    ...overrides,
  };
  return join(
    u16(fields.version),
    [fields.type],
    fields.sessionId,
    u32(fields.counter),
    fields.encapsulation ? long(fields.encapsulation) : [],
    long(new Uint8Array(fields.ciphertextLength).fill(0x5a)),
  );
}
const finishFrame = (overrides: Partial<FrameFields> = {}) =>
  encodeFrame({ type: 1, counter: 0, encapsulation: new Uint8Array(ENCAPSULATION), ...overrides });

function reason(data: Uint8Array): string {
  try {
    parseSessionFrame(data);
  } catch (error) {
    if (error instanceof SessionFrameError) return error.reason;
    throw error;
  }
  return 'parsed';
}

const frameSides = new Set(['finish', 'requests', 'responses']);
const frameSteps = vector.cases
  .filter(({ side }) => frameSides.has(side))
  .flatMap(({ name, steps }) => steps.map((step) => ({ case: name, ...step })));
const malformedNames = new Set(
  frameSteps.filter((step) => step.expect === 'malformed_frame').map((step) => step.object),
);
const parsedNames = [...new Set(frameSteps.map((step) => step.object))].filter(
  (name) => !malformedNames.has(name),
);
const otherSessionNames = new Set(
  frameSteps.filter((step) => step.expect === 'wrong_session').map((step) => step.object),
);

describe('session frame vectors', () => {
  it('cover malformed, parsed and other-session frames', () => {
    expect(malformedNames.size).toBeGreaterThan(0);
    expect(parsedNames.length).toBeGreaterThan(0);
    expect(otherSessionNames.size).toBeGreaterThan(0);
    // A frame object is either malformed in every step that uses it or in none, so splitting
    // the names into malformed and parsed loses no expectation.
    for (const name of malformedNames) {
      const expects = frameSteps.filter((step) => step.object === name).map((step) => step.expect);
      expect(expects.every((reason) => reason === 'malformed_frame')).toBe(true);
    }
  });

  it.each([...malformedNames])('refuses %s as malformed_frame', (name) => {
    expect(reason(object(name))).toBe('malformed_frame');
  });

  it.each(parsedNames)('parses %s, reading only its header', (name) => {
    const data = object(name);
    const frame = parseSessionFrame(data);
    const types = [undefined, 'finish', 'request', 'response', 'close'];
    expect(frame).toStrictEqual({
      version: 1,
      type: types[data[2] ?? 0],
      sessionId: data.slice(3, 19),
      counter: new DataView(data.buffer).getUint32(19),
      header: data.slice(0, 23),
    });
    if (otherSessionNames.has(name)) {
      expect(sessionIdText(frame.sessionId)).not.toBe(vector.handshake.session_id);
    } else {
      expect(sessionIdText(frame.sessionId)).toBe(vector.handshake.session_id);
    }
  });

  it("derives the handshake's session id from its hello's content hash", async () => {
    const hello = parseSignedObject(object(vector.handshake.hello));
    const helloHash = await contentHash(hello);
    expect(hex(helloHash)).toBe(vector.handshake.hello_hash);
    const sessionId = sessionIdFromHelloHash(helloHash);
    expect(sessionIdText(sessionId)).toBe(vector.handshake.session_id);
    expect(sessionId).toStrictEqual(parseSessionFrame(object(vector.handshake.finish)).sessionId);
  });
});

describe('parseSessionFrame', () => {
  it.each([
    [1, 'finish'],
    [2, 'request'],
    [3, 'response'],
    [4, 'close'],
  ])('reads type %i as %s', (type, name) => {
    const data =
      type === 1
        ? finishFrame({ counter: 0xffffffff })
        : encodeFrame({ type, counter: 0xffffffff });
    expect(parseSessionFrame(data)).toStrictEqual({
      version: 1,
      type: name,
      sessionId: SESSION,
      counter: 0xffffffff,
      header: data.slice(0, 23),
    });
  });

  it.each([0, 2, 0x0100, 0xffff])('refuses version %i', (version) => {
    expect(reason(encodeFrame({ version }))).toBe('malformed_frame');
    expect(reason(finishFrame({ version }))).toBe('malformed_frame');
  });

  it.each([0, 5, 0xff])('refuses type %i', (type) => {
    expect(reason(encodeFrame({ type }))).toBe('malformed_frame');
    expect(reason(encodeFrame({ type, encapsulation: new Uint8Array(ENCAPSULATION) }))).toBe(
      'malformed_frame',
    );
  });

  it('refuses every proper prefix, and any trailing bytes', () => {
    for (const data of [encodeFrame(), finishFrame()]) {
      for (let length = 0; length < data.length; length++) {
        if (reason(data.subarray(0, length)) !== 'malformed_frame') {
          throw new Error(`prefix ${length} of ${data.length}`);
        }
      }
      expect(reason(join(data, [0]))).toBe('malformed_frame');
      expect(reason(join(data, long(new Uint8Array(BUCKET + TAG))))).toBe('malformed_frame');
    }
  });

  it.each([1, 2, 4095, 4096])('accepts a ciphertext of %i buckets and the tag', (buckets) => {
    const ciphertextLength = buckets * BUCKET + TAG;
    expect(reason(encodeFrame({ ciphertextLength }))).toBe('parsed');
    expect(reason(finishFrame({ ciphertextLength }))).toBe('parsed');
  });

  it.each([
    ['no ciphertext', 0],
    ['the tag alone', TAG],
    ['0 buckets but a byte', TAG + 1],
    ['a bucket less a byte', BUCKET + TAG - 1],
    ['a bucket and a byte', BUCKET + TAG + 1],
    ['a bucket without the tag', BUCKET],
    ['4096 buckets and a byte', 4096 * BUCKET + TAG + 1],
    ['4097 buckets', 4097 * BUCKET + TAG],
  ])('refuses a ciphertext of %s', (_, ciphertextLength) => {
    expect(reason(encodeFrame({ ciphertextLength }))).toBe('malformed_frame');
    expect(reason(finishFrame({ ciphertextLength }))).toBe('malformed_frame');
  });

  it.each([2, 3, 4])('refuses an encapsulation on a frame of type %i', (type) => {
    expect(reason(encodeFrame({ type, encapsulation: new Uint8Array(ENCAPSULATION) }))).toBe(
      'malformed_frame',
    );
  });

  it('refuses a finish without an encapsulation', () => {
    expect(reason(encodeFrame({ type: 1, counter: 0 }))).toBe('malformed_frame');
    // Even a ciphertext field that is itself 1120 bytes long is not an encapsulation followed by one.
    expect(reason(encodeFrame({ type: 1, ciphertextLength: ENCAPSULATION }))).toBe(
      'malformed_frame',
    );
  });

  it.each([0, 1, 1119, 1121, 2240])('refuses a finish encapsulation of %i bytes', (length) => {
    expect(reason(finishFrame({ encapsulation: new Uint8Array(length) }))).toBe('malformed_frame');
  });

  it.each([0xffffffff, 0xfffffff0, 0x80000000, 2 ** 32 - ENCAPSULATION])(
    'refuses a length prefix of %i without reading past the input',
    (length) => {
      const header = encodeFrame().subarray(0, 23);
      const finishHeader = finishFrame().subarray(0, 23);
      const ciphertext = new Uint8Array(BUCKET + TAG);
      expect(reason(join(header, u32(length), ciphertext))).toBe('malformed_frame');
      expect(reason(join(finishHeader, u32(length), new Uint8Array(ENCAPSULATION)))).toBe(
        'malformed_frame',
      );
      expect(
        reason(join(finishHeader, long(new Uint8Array(ENCAPSULATION)), u32(length), ciphertext)),
      ).toBe('malformed_frame');
    },
  );

  it('accepts a frame of exactly the maximum length, and refuses one byte more', () => {
    const largest = finishFrame({ ciphertextLength: 4096 * BUCKET + TAG });
    expect(largest.length).toBe(MAXIMUM_FRAME);
    expect(reason(largest)).toBe('parsed');
    expect(reason(join(largest, [0]))).toBe('malformed_frame');
  });

  it('copies its input, and returns fields that share no bytes', () => {
    const input = encodeFrame();
    const frame = parseSessionFrame(input);
    input.fill(0);
    expect(frame.sessionId).toStrictEqual(SESSION);
    expect(frame.header).toStrictEqual(encodeFrame().subarray(0, 23));
    frame.header.fill(0);
    expect(frame.sessionId).toStrictEqual(SESSION);
    frame.sessionId.fill(0);
    expect(frame.header).toStrictEqual(new Uint8Array(23));
  });

  it('accepts a Buffer, and refuses anything but a Uint8Array', () => {
    const data = encodeFrame();
    const NodeBuffer = (globalThis as { Buffer?: { from(data: Uint8Array): Uint8Array } }).Buffer;
    if (!NodeBuffer) throw new Error('core tests run on Node, which has Buffer');
    expect(reason(NodeBuffer.from(data))).toBe('parsed');
    for (const other of [
      new Uint8Array(data).buffer,
      new DataView(new Uint8Array(data).buffer),
      new Uint16Array(data),
      Array.from(data),
      undefined,
    ]) {
      expect(() => parseSessionFrame(other as unknown as Uint8Array)).toThrow(TypeError);
    }
  });
});

describe('parseOwnedSessionFrame', () => {
  const names = [...malformedNames, ...parsedNames];
  const outcome = (parse: (data: Uint8Array) => unknown, data: Uint8Array) => {
    try {
      return parse(data);
    } catch (error) {
      if (error instanceof SessionFrameError) return error.reason;
      throw error;
    }
  };

  it.each(names)('reads the vector frame %s as parseSessionFrame does', (name) => {
    expect(outcome(parseOwnedSessionFrame, object(name))).toStrictEqual(
      outcome(parseSessionFrame, object(name)),
    );
  });

  it('reads the largest frame, and refuses one byte more', () => {
    const largest = finishFrame({ ciphertextLength: 4096 * BUCKET + TAG });
    expect(parseOwnedSessionFrame(largest).type).toBe('finish');
    expect(() => parseOwnedSessionFrame(join(largest, [0]))).toThrow(SessionFrameError);
  });

  it('returns copies of the header and session id, not views of its input', () => {
    const input = encodeFrame();
    const frame = parseOwnedSessionFrame(input);
    expect(frame.header.buffer).not.toBe(input.buffer);
    expect(frame.sessionId.buffer).not.toBe(input.buffer);
    expect(frame.sessionId.buffer).not.toBe(frame.header.buffer);
    input.fill(0);
    expect(frame.sessionId).toStrictEqual(SESSION);
    expect(frame.header).toStrictEqual(encodeFrame().subarray(0, 23));
  });

  it('reads its input in place, where parseSessionFrame copies it', () => {
    const largest = finishFrame({ ciphertextLength: 4096 * BUCKET + TAG });
    const copies = (parse: (data: Uint8Array) => unknown) => {
      const sizes: number[] = [];
      const Real = Uint8Array;
      vi.stubGlobal(
        'Uint8Array',
        new Proxy(Real, {
          construct(target, args, newTarget) {
            const array = Reflect.construct(target, args, newTarget) as Uint8Array;
            if (array.length >= 1 << 20) sizes.push(array.length);
            return array;
          },
        }),
      );
      try {
        parse(largest);
      } finally {
        vi.unstubAllGlobals();
      }
      return sizes;
    };
    expect(copies(parseSessionFrame)).toStrictEqual([largest.length]);
    expect(copies(parseOwnedSessionFrame)).toStrictEqual([]);
  });

  it('refuses shared memory, and anything but a Uint8Array', () => {
    const data = encodeFrame();
    const shared = new Uint8Array(new SharedArrayBuffer(data.length));
    shared.set(data);
    expect(() => parseOwnedSessionFrame(shared)).toThrow(TypeError);
    for (const other of [data.buffer, Array.from(data), new Uint16Array(data), undefined]) {
      expect(() => parseOwnedSessionFrame(other as unknown as Uint8Array)).toThrow(TypeError);
    }
  });
});

describe('exceedsMaximumFrameLength', () => {
  it('is true only past the largest frame', () => {
    expect(exceedsMaximumFrameLength(0)).toBe(false);
    expect(exceedsMaximumFrameLength(MAXIMUM_FRAME)).toBe(false);
    expect(exceedsMaximumFrameLength(MAXIMUM_FRAME + 1)).toBe(true);
    expect(exceedsMaximumFrameLength(Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(exceedsMaximumFrameLength(2 ** 64)).toBe(true);
  });

  it.each([-1, 0.5, MAXIMUM_FRAME + 0.5, Number.NaN, Infinity, -Infinity])(
    'refuses %d as a length',
    (length) => {
      expect(() => exceedsMaximumFrameLength(length)).toThrow(RangeError);
    },
  );

  it.each([['5'], [5n], [undefined], [null]])('refuses %o as a number', (length) => {
    expect(() => exceedsMaximumFrameLength(length as unknown as number)).toThrow(TypeError);
  });
});

describe('session ids', () => {
  const hash = Uint8Array.from({ length: 32 }, (_, index) => index);

  it('are the first 16 bytes of the hello content hash, copied', () => {
    const input = new Uint8Array(hash);
    const sessionId = sessionIdFromHelloHash(input);
    input.fill(0xff);
    expect(sessionId).toStrictEqual(hash.slice(0, 16));
    expect(sessionId.buffer.byteLength).toBe(16);
  });

  it('are written as 32 lowercase hex digits', () => {
    expect(sessionIdText(Uint8Array.from([0xab, 0xcd, 0xef, 0x09, ...new Uint8Array(12)]))).toBe(
      'abcdef09000000000000000000000000',
    );
    expect(sessionIdText(new Uint8Array(16).fill(0xff))).toBe('f'.repeat(32));
  });

  it.each([0, 16, 31, 33, 64])('refuse a hello content hash of %i bytes', (length) => {
    expect(() => sessionIdFromHelloHash(new Uint8Array(length))).toThrow(RangeError);
  });

  it.each([0, 15, 17, 32])('refuse to write %i bytes as a session id', (length) => {
    expect(() => sessionIdText(new Uint8Array(length))).toThrow(RangeError);
  });

  it('refuse anything but a Uint8Array', () => {
    for (const other of [hash.buffer, Array.from(hash), 'ab'.repeat(16), undefined]) {
      expect(() => sessionIdFromHelloHash(other as unknown as Uint8Array)).toThrow(TypeError);
      expect(() => sessionIdText(other as unknown as Uint8Array)).toThrow(TypeError);
    }
  });
});
