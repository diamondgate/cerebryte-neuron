// The edge as the Worker serves it, inside workerd, with vitest.config.ts's fleets and test-only
// operator token: what the Worker reads from its bindings, and how far it reads a body. The edge's
// contract itself, as every target serves it, is test/conformance.test.ts's.
import { ENGINE_COMMIT, VERSION } from '@cerebryte-neuron/core';
import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import pin from '../../../spec/engine/PIN.json' with { type: 'json' };
import vector from '../../../spec/engine/session.json' with { type: 'json' };

const FLEET = vector.fleet_id.toLowerCase();
const OTHER = '0b9e8f4a-2c61-4d3e-9f70-5a1b2c3d4e5f';
const MAXIMUM_FRAME = 4_195_471;
const SESSION_FRAME = 'application/vnd.cerebryte.session-frame';
const origin = 'https://neuron.test';
/** The test-only operator token vitest.config.ts binds as the secret NEURON_OPERATOR_TOKEN. */
const OPERATOR_TOKEN = 'TEST-ONLY-FAKE-OPERATOR-TOKEN-000000000000000000';

const fetch = (path: string, init?: RequestInit) =>
  exports.default.fetch(new Request(`${origin}${path}`, init));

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

describe('worker', () => {
  it('serves the fleets its NEURON_FLEETS lists', () => {
    expect(JSON.parse(env.NEURON_FLEETS)).toStrictEqual({ fleets: [{ id: FLEET }, { id: OTHER }] });
  });

  it('stops reading a streamed frame once it passes the bound', async () => {
    const chunk = 64 * 1024;
    const { counter, stream } = countedBody(chunk);
    const res = await fetch(`/v1/fleets/${FLEET}/sessions/frames`, {
      method: 'POST',
      body: stream,
      headers: { 'content-type': SESSION_FRAME },
    });
    expect(res.status).toBe(413);
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(await res.text()).toBe(JSON.stringify({ reason: 'body_too_large' }));
    expect(counter.pulls).toBeLessThanOrEqual(Math.ceil(MAXIMUM_FRAME / chunk) + 2);
  });

  describe('the operator status', () => {
    it('reads its token from the secret NEURON_OPERATOR_TOKEN', () => {
      const secrets: Env & { readonly NEURON_OPERATOR_TOKEN?: string } = env;
      expect(secrets.NEURON_OPERATOR_TOKEN).toBe(OPERATOR_TOKEN);
    });

    it("answers the token with the Worker's fleets and bindings", async () => {
      const res = await fetch('/v1/operator/status', {
        headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
      });
      expect(res.status).toBe(200);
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
  });
});
