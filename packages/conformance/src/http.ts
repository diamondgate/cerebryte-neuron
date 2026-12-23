// What the suite sends and how it compares answers: requests to the target's edge, the engine's
// vectors as bytes, bodies streamed in pieces, and an answer's status, headers and exact bytes.
import { expect } from 'vitest';
import vector from '../../../spec/engine/session.json' with { type: 'json' };

/** The origin every request is sent to: an example, served by no one. */
export const ORIGIN = 'https://neuron.test';
/** The largest hello the edge takes (cerebryte-neuron#1, "Abuse resistance"). */
export const MAXIMUM_HELLO = 16 * 1024;
/** The largest session frame (the engine's docs/spec/session.md, "Frames"). */
export const MAXIMUM_FRAME = 4_195_471;
export const SIGNED_OBJECT = 'application/vnd.cerebryte.signed-object';
export const SESSION_FRAME = 'application/vnd.cerebryte.session-frame';
/** A well-formed fleet id that no target serves. */
export const UNLISTED = '9d3f2a10-7b4c-4e8d-a1f2-6c5b4a3d2e1f';

export const responder = (fleet: string) => `/v1/fleets/${fleet}/sessions/responder`;
export const sessions = (fleet: string) => `/v1/fleets/${fleet}/sessions`;
export const frames = (fleet: string) => `/v1/fleets/${fleet}/sessions/frames`;

export const bytes = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));

const objects: Record<string, string> = vector.objects;
/** The session vectors' object named `name`. */
export function object(name: string): Uint8Array<ArrayBuffer> {
  const encoded = objects[name];
  if (encoded === undefined) throw new Error(`no object named ${name}`);
  return bytes(encoded);
}

/** A request to `path` on the example origin; a streamed body is sent half duplex. */
export function request(path: string, init: RequestInit = {}): Request {
  const streamed = init.body instanceof ReadableStream;
  return new Request(
    `${ORIGIN}${path}`,
    streamed ? ({ ...init, duplex: 'half' } as RequestInit) : init,
  );
}

/** A POST of `body` to `path`, with `type` as its Content-Type unless it is null. */
export function posting(
  path: string,
  type: string | null,
  body?: BodyInit,
  headers: Record<string, string> = {},
): Request {
  return request(path, {
    method: 'POST',
    ...(body === undefined ? {} : { body }),
    headers: { ...(type === null ? {} : { 'content-type': type }), ...headers },
  });
}

/** Every header, as name and value pairs in order. */
export function headerList(res: Response): [string, string][] {
  const list: [string, string][] = [];
  res.headers.forEach((value, name) => list.push([name, value]));
  return list;
}

/** Status, every header and the exact body bytes. */
export async function snapshot(res: Response) {
  return {
    status: res.status,
    headers: headerList(res),
    body: new Uint8Array(await res.arrayBuffer()),
  };
}

/** That `res` is the Problem `reason`, with `status`, as JSON and nothing more. */
export async function expectProblem(res: Response, status: number, reason: string) {
  expect(res.status).toBe(status);
  expect(res.headers.get('content-type')).toBe('application/json');
  expect(await res.text()).toBe(JSON.stringify({ reason }));
}

/** `body` in chunks of `size` bytes. */
export const chunked = (body: Uint8Array, size: number) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < body.length; offset += size) {
        controller.enqueue(body.slice(offset, offset + size));
      }
      controller.close();
    },
  });

/** A body that never arrives: an edge that waits for it never answers. */
export const stalledBody = () =>
  new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => undefined) });
