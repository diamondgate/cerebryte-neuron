// The edge as the Worker serves it, inside workerd, with vitest.config.ts's fleets and test-only
// operator token.
import { ENGINE_COMMIT, VERSION } from '@cerebryte-neuron/core';
import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import pin from '../../../spec/engine/PIN.json' with { type: 'json' };
import vector from '../../../spec/engine/session.json' with { type: 'json' };

const FLEET = vector.fleet_id.toLowerCase();
const OTHER = '0b9e8f4a-2c61-4d3e-9f70-5a1b2c3d4e5f';
const UNLISTED = '9d3f2a10-7b4c-4e8d-a1f2-6c5b4a3d2e1f';
const MAXIMUM_FRAME = 4_195_471;
const SIGNED_OBJECT = 'application/vnd.cerebryte.signed-object';
const SESSION_FRAME = 'application/vnd.cerebryte.session-frame';
const origin = 'https://neuron.test';
/** The test-only operator token vitest.config.ts binds as the secret NEURON_OPERATOR_TOKEN. */
const OPERATOR_TOKEN = 'TEST-ONLY-FAKE-OPERATOR-TOKEN-000000000000000000';

const objects: Record<string, string> = vector.objects;
const object = (name: string) => {
  const encoded = objects[name];
  if (encoded === undefined) throw new Error(`no object named ${name}`);
  return Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
};

const fetch = (path: string, init?: RequestInit) =>
  exports.default.fetch(new Request(`${origin}${path}`, init));
const post = (path: string, type: string, body: BodyInit, headers: Record<string, string> = {}) =>
  fetch(path, { method: 'POST', body, headers: { 'content-type': type, ...headers } });

async function snapshot(res: Response) {
  const headers: [string, string][] = [];
  res.headers.forEach((value, name) => headers.push([name, value]));
  return { status: res.status, headers, body: new Uint8Array(await res.arrayBuffer()) };
}

async function expectProblem(res: Response, status: number, reason: string) {
  expect(res.status).toBe(status);
  expect(res.headers.get('content-type')).toBe('application/json');
  expect(await res.text()).toBe(JSON.stringify({ reason }));
}

/** A body that counts the chunks it was asked for. */
function countedBody(chunk: number) {
  const counter = { pulls: 0 };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      counter.pulls++;
      controller.enqueue(new Uint8Array(chunk));
    },
  });
  return { counter, stream };
}

/** A body that never arrives: reading it would never finish. */
const stalledBody = () =>
  new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => undefined) });

describe('worker', () => {
  it('reports health', async () => {
    const res = await fetch('/health');

    expect(res.status).toBe(200);
    expect(await res.json()).toStrictEqual({ status: 'ok' });
  });

  it('serves the fleets its NEURON_FLEETS lists', () => {
    expect(JSON.parse(env.NEURON_FLEETS)).toStrictEqual({ fleets: [{ id: FLEET }, { id: OTHER }] });
  });

  it('answers an unlisted fleet exactly as an unknown path', async () => {
    const expected = await snapshot(await fetch('/nope'));
    expect(expected.status).toBe(404);
    for (const path of [
      `/v1/fleets/${UNLISTED}/sessions/responder`,
      `/v1/fleets/${FLEET.toUpperCase()}/sessions/responder`,
      `/v1/fleets/${FLEET}/nope`,
    ]) {
      expect(await snapshot(await fetch(path))).toStrictEqual(expected);
    }
    const hello = await post(`/v1/fleets/${UNLISTED}/sessions`, SIGNED_OBJECT, stalledBody());
    expect(await snapshot(hello)).toStrictEqual(expected);
  });

  it('answers the responder 503 fleet_link_down, with Retry-After', async () => {
    const res = await fetch(`/v1/fleets/${FLEET}/sessions/responder`);
    expect(res.headers.get('retry-after')).toBe('5');
    await expectProblem(res, 503, 'fleet_link_down');
  });

  it('refuses another method with 405 and Allow', async () => {
    const res = await fetch(`/v1/fleets/${FLEET}/sessions`, { method: 'PUT' });
    expect(res.headers.get('allow')).toBe('POST');
    await expectProblem(res, 405, 'method_not_allowed');
  });

  it('answers the vector hello 503 fleet_link_down', async () => {
    const res = await post(`/v1/fleets/${FLEET}/sessions`, SIGNED_OBJECT, object('hello'));
    await expectProblem(res, 503, 'fleet_link_down');
  });

  it('refuses the vector accept as a hello with 400 unexpected_object_type', async () => {
    const res = await post(`/v1/fleets/${FLEET}/sessions`, SIGNED_OBJECT, object('accept'));
    await expectProblem(res, 400, 'unexpected_object_type');
  });

  it('refuses a hello of 16 KiB and a byte with 413 body_too_large', async () => {
    const res = await post(`/v1/fleets/${FLEET}/sessions`, SIGNED_OBJECT, new Uint8Array(16385));
    await expectProblem(res, 413, 'body_too_large');
  });

  it('refuses another media type with 415', async () => {
    const res = await post(`/v1/fleets/${FLEET}/sessions/frames`, SIGNED_OBJECT, object('finish'));
    await expectProblem(res, 415, 'unsupported_media_type');
  });

  it('answers the vector finish 503 fleet_link_down', async () => {
    const res = await post(`/v1/fleets/${FLEET}/sessions/frames`, SESSION_FRAME, object('finish'));
    await expectProblem(res, 503, 'fleet_link_down');
  });

  it('refuses a truncated vector frame with 400 malformed_frame', async () => {
    const body = object('request-truncated');
    const res = await post(`/v1/fleets/${FLEET}/sessions/frames`, SESSION_FRAME, body);
    await expectProblem(res, 400, 'malformed_frame');
  });

  it('refuses a declared frame length over the bound without waiting for the body', async () => {
    const res = await post(`/v1/fleets/${FLEET}/sessions/frames`, SESSION_FRAME, stalledBody(), {
      'content-length': String(MAXIMUM_FRAME + 1),
    });
    await expectProblem(res, 413, 'body_too_large');
  });

  describe('a frame streamed with a declared length', () => {
    const valid = object('finish');
    const chunked = () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (let offset = 0; offset < valid.length; offset += 1000) {
            controller.enqueue(valid.slice(offset, offset + 1000));
          }
          controller.close();
        },
      });
    const send = (length: number) =>
      post(`/v1/fleets/${FLEET}/sessions/frames`, SESSION_FRAME, chunked(), {
        'content-length': String(length),
      });

    it('is answered as without one when the length is right', async () => {
      await expectProblem(await send(valid.length), 503, 'fleet_link_down');
      const undeclared = await post(
        `/v1/fleets/${FLEET}/sessions/frames`,
        SESSION_FRAME,
        chunked(),
      );
      await expectProblem(undeclared, 503, 'fleet_link_down');
    });

    it('is refused with 413 body_too_large when longer than declared', async () => {
      await expectProblem(await send(valid.length - 1), 413, 'body_too_large');
    });

    it('is refused with 400 body_unreadable when shorter than declared', async () => {
      await expectProblem(await send(valid.length + 1), 400, 'body_unreadable');
    });
  });

  it('stops reading a streamed frame once it passes the bound', async () => {
    const chunk = 64 * 1024;
    const { counter, stream } = countedBody(chunk);
    const res = await post(`/v1/fleets/${FLEET}/sessions/frames`, SESSION_FRAME, stream);
    await expectProblem(res, 413, 'body_too_large');
    expect(counter.pulls).toBeLessThanOrEqual(Math.ceil(MAXIMUM_FRAME / chunk) + 2);
  });

  describe('the operator status', () => {
    const status = (init?: RequestInit) => fetch('/v1/operator/status', init);
    const withToken = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });

    it('reads its token from the secret NEURON_OPERATOR_TOKEN', () => {
      const secrets: Env & { readonly NEURON_OPERATOR_TOKEN?: string } = env;
      expect(secrets.NEURON_OPERATOR_TOKEN).toBe(OPERATOR_TOKEN);
    });

    it("answers the token with the Worker's fleets and bindings, uncached", async () => {
      const res = await status(withToken(OPERATOR_TOKEN));
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toStrictEqual({
        neuron: { version: VERSION },
        engine: { commit: pin.commit },
        fleets: [
          { id: FLEET, link: 'down' },
          { id: OTHER, link: 'down' },
        ],
        limits: { address: 'bound', addressSignIn: 'bound', fleetSignIn: 'bound' },
        metrics: 'bound',
      });
      expect(ENGINE_COMMIT).toBe(pin.commit);
    });

    it('answers anything but the token exactly as an unknown path', async () => {
      const expected = await snapshot(await fetch('/nope'));
      expect(expected.status).toBe(404);
      for (const init of [
        undefined,
        withToken(`${OPERATOR_TOKEN.slice(0, -1)}1`),
        withToken(''),
        { headers: { authorization: `Basic ${btoa(`operator:${OPERATOR_TOKEN}`)}` } },
        { headers: { authorization: `Bearer ${'A'.repeat(10 * 1024)}` } },
      ]) {
        expect(await snapshot(await status(init))).toStrictEqual(expected);
      }
      const posted = await snapshot(await status({ method: 'POST', ...withToken(OPERATOR_TOKEN) }));
      expect(posted).toStrictEqual(await snapshot(await fetch('/nope', { method: 'POST' })));
    });
  });
});
