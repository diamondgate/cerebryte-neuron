// The session vectors' frames, parsed inside workerd as a relay would: malformed_frame where the
// vectors expect it, every other frame read by its header alone, and the handshake's session id
// derived from its hello.
import {
  contentHash,
  exceedsMaximumFrameLength,
  parseSessionFrame,
  parseSignedObject,
  SessionFrameError,
  sessionIdFromHelloHash,
  sessionIdText,
} from '@cerebryte-neuron/core';
import { describe, expect, it } from 'vitest';
import vector from '../../../spec/engine/session.json' with { type: 'json' };

const objects: Record<string, string> = vector.objects;
const object = (name: string) => {
  const encoded = objects[name];
  if (encoded === undefined) throw new Error(`no object named ${name}`);
  return Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
};

const frameSides = new Set(['finish', 'requests', 'responses']);
const frameSteps = vector.cases
  .filter(({ side }) => frameSides.has(side))
  .flatMap(({ steps }) => steps);
const malformedNames = new Set(
  frameSteps.filter((step) => step.expect === 'malformed_frame').map((step) => step.object),
);
const otherSessionNames = new Set(
  frameSteps.filter((step) => step.expect === 'wrong_session').map((step) => step.object),
);
const frameNames = [...new Set(frameSteps.map((step) => step.object))];

describe('session frame vectors in workerd', () => {
  it.each(frameNames)('%s', (name) => {
    const data = object(name);
    if (malformedNames.has(name)) {
      expect(() => parseSessionFrame(data)).toThrow(SessionFrameError);
      return;
    }
    const frame = parseSessionFrame(data);
    expect(frame.header).toStrictEqual(data.slice(0, 23));
    expect(sessionIdText(frame.sessionId) === vector.handshake.session_id).toBe(
      !otherSessionNames.has(name),
    );
  });

  it("derives the handshake's session id from its hello", async () => {
    const hash = await contentHash(parseSignedObject(object(vector.handshake.hello)));
    expect(sessionIdText(sessionIdFromHelloHash(hash))).toBe(vector.handshake.session_id);
  });

  it('bounds a frame at 4 195 471 bytes', () => {
    expect(exceedsMaximumFrameLength(4_195_471)).toBe(false);
    expect(exceedsMaximumFrameLength(4_195_472)).toBe(true);
  });
});
