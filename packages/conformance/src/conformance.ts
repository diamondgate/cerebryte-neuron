// The black-box conformance suite (cerebryte-neuron#1, "Cloudflare and generic-binary parity"):
// Neuron's edge contract, checked only through what a client sends and what it is answered, so
// every target, whatever runs it, is held to the same answers. It covers the health check and the
// document, the answer every path Neuron does not serve gets, the methods, media types, sizes and
// structure the relay operations check, the operator status, and the address limit, all against
// the engine's vectors. What a target does inside, its metrics, logs, limiter keys or buffers, is
// its own tests' to check.
//
// A target reached over a socket frames each body by its Content-Length, as HTTP/1.1 does: what is
// sent past it is the start of the connection's next request, never more of the body. There, a
// body sent longer than it declares is checked to be read no further than it declares, where a
// target that takes each request whole, as a Fetch Request, refuses it for running past.
//
// Every request but the address limit's carries no client address, so the address limits never
// apply to it. Its hellos stay well within the fleet sign-in allowance a target starts with, 120
// a minute per fleet; core's run of the suite, whose limits never refill, fails should they not.
// Only the address limit's case assumes anything of a limit, and only what the target says.
import { describe, expect, it } from 'vitest';
import committed from '../../../openapi/neuron.openapi.json' with { type: 'json' };
import pin from '../../../spec/engine/PIN.json' with { type: 'json' };
import vector from '../../../spec/engine/session.json' with { type: 'json' };
import signedObjects from '../../../spec/engine/signed-object.json' with { type: 'json' };
import {
  bytes,
  chunked,
  expectProblem,
  frames,
  headerList,
  MAXIMUM_FRAME,
  MAXIMUM_HELLO,
  object,
  posting,
  request,
  responder,
  SESSION_FRAME,
  sessions,
  SIGNED_OBJECT,
  snapshot,
  stalledBody,
  UNLISTED,
} from './http.js';
import type { AddressLimit, ConformanceTarget } from './target.js';

const STATUS = '/v1/operator/status';

/** The signed-object vectors refused for their structure alone, before any signature is read. */
const structuralReasons = new Set([
  'malformed',
  'protocol_version_below_floor',
  'unsupported_protocol_version',
  'signer_list_mismatch',
]);
const structural = signedObjects.cases.flatMap(({ steps }) =>
  steps.filter((step) => structuralReasons.has(step.expect)),
);
const signedObject = (name: string) => {
  const encoded = (signedObjects.objects as Record<string, string>)[name];
  if (encoded === undefined) throw new Error(`no signed object named ${name}`);
  return bytes(encoded);
};

/** Registers the suite's cases against `target`. */
export function conformance(target: ConformanceTarget): void {
  const { fleet: FLEET, otherFleet: OTHER } = target;
  const fetch = (path: string, init?: RequestInit) => target.fetch(request(path, init));
  const post = (
    path: string,
    type: string | null,
    body?: BodyInit,
    headers?: Record<string, string>,
  ) => target.fetch(posting(path, type, body, headers));
  /** What a path Neuron does not serve is answered, by `method`. */
  const unknownPath = async (method = 'GET') => snapshot(await fetch('/nope', { method }));

  describe('the health check and the document', () => {
    it('reports health', async () => {
      const res = await fetch('/health');
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toMatch(/^application\/json/);
      expect(await res.json()).toStrictEqual({ status: 'ok' });
    });

    it('serves the committed OpenAPI document', async () => {
      const res = await fetch('/openapi.json');
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toMatch(/^application\/json/);
      expect(await res.json()).toStrictEqual(committed);
    });

    it('serves every operation its document lists', async () => {
      const operations = Object.entries(committed.paths).flatMap(([path, item]) =>
        Object.entries(item).map(([method, operation]) => ({
          method: method.toUpperCase(),
          path: path.replace('{fleetId}', FLEET),
          secured: 'security' in operation,
        })),
      );
      expect(operations.length).toBe(5);
      expect(operations.filter(({ secured }) => secured).map(({ path }) => path)).toStrictEqual([
        STATUS,
      ]);
      for (const { method, path, secured } of operations) {
        if (secured && target.operator.kind === 'separate') {
          // Served on its own listener, never the edge: see the operator status's cases.
          continue;
        }
        const headers: Record<string, string> =
          secured && target.operator.kind === 'edge'
            ? { authorization: `Bearer ${target.operator.token}` }
            : {};
        const res = await fetch(path, { method, headers });
        expect([path, method, [404, 405].includes(res.status)]).toStrictEqual([
          path,
          method,
          false,
        ]);
      }
    });
  });

  describe('a path Neuron does not serve', () => {
    it('is answered 404 not_found', async () => {
      await expectProblem(await fetch('/nope'), 404, 'not_found');
    });

    it.each([
      ['an unknown path', '/v1/nope'],
      ['an unknown path under a served fleet', `/v1/fleets/${FLEET}/nope`],
      ['a served fleet alone', `/v1/fleets/${FLEET}`],
      ['a trailing slash', `${sessions(FLEET)}/`],
      ['the fleets alone', '/v1/fleets'],
      ['an unlisted fleet', responder(UNLISTED)],
      ['a served fleet in uppercase', responder(FLEET.toUpperCase())],
      ['a served fleet without hyphens', responder(FLEET.replaceAll('-', ''))],
      [
        'a served fleet percent-encoded',
        responder(`%${FLEET.charCodeAt(0).toString(16)}${FLEET.slice(1)}`),
      ],
      ['an operation percent-encoded', `/v1/fleets/${FLEET}/sessions/responde%72`],
      ['a fleet id that is not a UUID', responder('fleet')],
      ['an empty fleet id', '/v1/fleets//sessions/responder'],
      ['a trailing slash on the health check', '/health/'],
    ])('answers %s exactly as an unknown path, by any method', async (_, path) => {
      const expected = await unknownPath();
      expect(expected.status).toBe(404);
      for (const method of ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS']) {
        expect(await snapshot(await fetch(path, { method }))).toStrictEqual(expected);
      }
    });

    it.each([
      ['responder', responder, 'GET', null],
      ['sessions', sessions, 'POST', SIGNED_OBJECT],
      ['frames', frames, 'POST', SESSION_FRAME],
    ] as const)(
      'answers %s of an unlisted fleet as an unknown path, without waiting for the body',
      async (_, path, method, type) => {
        const expected = await unknownPath();
        const res = await fetch(path(UNLISTED), {
          method,
          ...(method === 'POST' ? { body: stalledBody() } : {}),
          headers: type ? { 'content-type': type } : {},
        });
        expect(await snapshot(res)).toStrictEqual(expected);
      },
    );

    it('answers a valid hello to an unlisted fleet as an unknown path', async () => {
      const res = await post(sessions(UNLISTED), SIGNED_OBJECT, object(vector.handshake.hello));
      expect(await snapshot(res)).toStrictEqual(await unknownPath());
    });
  });

  describe('a served path', () => {
    it.each([
      [responder(FLEET), 'GET', ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']],
      [sessions(FLEET), 'POST', ['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS']],
      [frames(FLEET), 'POST', ['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS']],
      ['/health', 'GET', ['POST', 'DELETE']],
      ['/openapi.json', 'GET', ['POST', 'PUT']],
    ])('refuses %s by any method but %s, with 405 and Allow', async (path, allow, methods) => {
      for (const method of methods) {
        const res = await fetch(path, { method });
        expect(res.status).toBe(405);
        expect(res.headers.get('allow')).toBe(allow);
        if (method === 'HEAD') {
          expect(await res.text()).toBe('');
        } else {
          await expectProblem(res, 405, 'method_not_allowed');
        }
      }
    });
  });

  describe('the responder', () => {
    it('is answered 503 fleet_link_down, with Retry-After', async () => {
      const res = await fetch(responder(FLEET));
      expect(res.headers.get('retry-after')).toBe('5');
      await expectProblem(res, 503, 'fleet_link_down');
    });

    it('answers HEAD as GET, without a body', async () => {
      const res = await fetch(responder(FLEET), { method: 'HEAD' });
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('5');
      expect(await res.text()).toBe('');
    });
  });

  describe.each([
    ['a hello', sessions(FLEET), SIGNED_OBJECT, object(vector.handshake.hello)],
    ['a frame', frames(FLEET), SESSION_FRAME, object(vector.handshake.finish)],
  ])('%s', (_, path, type, valid) => {
    const streamed = (body: ReadableStream, headers?: Record<string, string>) =>
      post(path, type, body, headers);
    const declaring = (length: number) => ({ 'content-length': String(length) });
    const invalid = valid.slice(0, valid.length - 1024);

    it.each([
      ['no content type', null],
      ['another media type', 'application/octet-stream'],
      ['JSON', 'application/json'],
      ['the other operation’s media type', type === SIGNED_OBJECT ? SESSION_FRAME : SIGNED_OBJECT],
      ['a parameter', `${type}; charset=utf-8`],
      ['a suffix', `${type}+json`],
      ['a prefix of it', type.slice(0, -1)],
    ])('refuses %s with 415 unsupported_media_type', async (_, contentType) => {
      await expectProblem(await post(path, contentType, valid), 415, 'unsupported_media_type');
    });

    it('takes its media type in any case', async () => {
      await expectProblem(await post(path, type.toUpperCase(), valid), 503, 'fleet_link_down');
    });

    it('checks the media type before the size', async () => {
      const res = await post(path, 'text/plain', stalledBody(), {
        'content-length': String(2 ** 40),
      });
      await expectProblem(res, 415, 'unsupported_media_type');
    });

    // Not an empty one: sent through workerd, it does not reach the Worker as sent.
    it.each(['abc', '-1', '1.5', '1e3', '0x10', '1, 1'])(
      'refuses a Content-Length of %o with 400 body_unreadable',
      async (length) => {
        const res = await post(path, type, valid, { 'content-length': length });
        await expectProblem(res, 400, 'body_unreadable');
      },
    );

    it('answers a valid body 503 fleet_link_down, with Retry-After', async () => {
      const res = await post(path, type, valid);
      expect(res.headers.get('retry-after')).toBe('5');
      await expectProblem(res, 503, 'fleet_link_down');
    });

    it.each([
      ['in small chunks', 7],
      ['in chunks of 1000 bytes', 1000],
      ['in one chunk', valid.length],
    ])('takes a valid body streamed %s, declared or not', async (_, size) => {
      await expectProblem(await streamed(chunked(valid, size)), 503, 'fleet_link_down');
      const declared = await streamed(chunked(valid, size), declaring(valid.length));
      await expectProblem(declared, 503, 'fleet_link_down');
    });

    it('refuses an invalid body streamed in chunks the same, declared or not', async () => {
      const reason = type === SIGNED_OBJECT ? 'malformed' : 'malformed_frame';
      await expectProblem(await streamed(chunked(invalid, 7)), 400, reason);
      const declared = await streamed(chunked(invalid, 7), declaring(invalid.length));
      await expectProblem(declared, 400, reason);
    });

    it.skipIf(target.overSocket).each([1, 7, 1000, valid.length])(
      'refuses a body longer than it declares, in chunks of %i, with 413 body_too_large',
      async (size) => {
        const res = await streamed(chunked(valid, size), declaring(valid.length - 1));
        await expectProblem(res, 413, 'body_too_large');
      },
    );

    it.runIf(target.overSocket).each([1, 7, 1000, valid.length])(
      'reads a body sent longer than it declares, in chunks of %i, no further than it declares',
      async (size) => {
        const res = await streamed(chunked(valid, size), declaring(valid.length - 1));
        await expectProblem(res, 400, type === SIGNED_OBJECT ? 'malformed' : 'malformed_frame');
      },
    );

    it.each([1, 7, 1000, valid.length])(
      'refuses a body shorter than it declares, in chunks of %i, with 400 body_unreadable',
      async (size) => {
        const res = await streamed(chunked(valid, size), declaring(valid.length + 1));
        await expectProblem(res, 400, 'body_unreadable');
      },
    );

    it('refuses a declared length without a body with 400 body_unreadable', async () => {
      await expectProblem(await post(path, type, undefined, declaring(16)), 400, 'body_unreadable');
    });

    it('never echoes what the request sent', async () => {
      const marker = new TextEncoder().encode('MARKER-7f3a');
      const res = await post(`${path}?q=MARKER-7f3a`, type, marker, { 'x-marker': 'MARKER-7f3a' });
      expect(await res.text()).not.toContain('MARKER');
      expect(headerList(res).flat().join('\n')).not.toContain('MARKER');
    });
  });

  describe('POST /v1/fleets/{fleetId}/sessions', () => {
    const path = sessions(FLEET);
    const hello = (body: BodyInit, fleet = FLEET) => post(sessions(fleet), SIGNED_OBJECT, body);

    it(`takes a body of ${MAXIMUM_HELLO} bytes, and refuses one more with 413 body_too_large`, async () => {
      await expectProblem(await hello(new Uint8Array(MAXIMUM_HELLO)), 400, 'malformed');
      await expectProblem(await hello(new Uint8Array(MAXIMUM_HELLO + 1)), 413, 'body_too_large');
    });

    it('refuses a declared length over the bound without waiting for the body', async () => {
      const res = await post(path, SIGNED_OBJECT, stalledBody(), {
        'content-length': String(MAXIMUM_HELLO + 1),
      });
      await expectProblem(res, 413, 'body_too_large');
    });

    it('refuses an undeclared body streamed past the bound with 413 body_too_large', async () => {
      const res = await hello(chunked(new Uint8Array(2 * MAXIMUM_HELLO), 1024));
      await expectProblem(res, 413, 'body_too_large');
    });

    it.skipIf(target.overSocket)(
      'refuses a body far longer than it declares with 413 body_too_large',
      async () => {
        const res = await post(
          path,
          SIGNED_OBJECT,
          chunked(new Uint8Array(2 * MAXIMUM_HELLO), 1024),
          { 'content-length': '10' },
        );
        await expectProblem(res, 413, 'body_too_large');
      },
    );

    it.runIf(target.overSocket)(
      'reads a body sent far longer than it declares no further than it declares',
      async () => {
        const res = await post(
          path,
          SIGNED_OBJECT,
          chunked(new Uint8Array(2 * MAXIMUM_HELLO), 1024),
          { 'content-length': '10' },
        );
        await expectProblem(res, 400, 'malformed');
      },
    );

    it.each([
      ['an empty body', new Uint8Array(0)],
      ['bytes that are not a signed object', new TextEncoder().encode('{"hello":"coordinator"}')],
      ['a truncated hello', object(vector.handshake.hello).slice(0, 200)],
      ['a hello with a trailing byte', Uint8Array.from([...object(vector.handshake.hello), 0])],
      ['a session frame', object(vector.handshake.finish)],
    ])('refuses %s with 400 malformed', async (_, body) => {
      await expectProblem(await hello(body), 400, 'malformed');
    });

    it.each(structural.map(({ object, expect }) => [object, expect] as const))(
      'refuses the signed-object vector %s with 400 %s, for its structure alone',
      async (name, reason) => {
        await expectProblem(await hello(signedObject(name)), 400, reason);
      },
    );

    it.each([
      ['the session vector accept', object('accept')],
      ['the signed-object vector job spec', signedObject('valid')],
    ])('refuses %s, of another type, with 400 unexpected_object_type', async (_, body) => {
      await expectProblem(await hello(body), 400, 'unexpected_object_type');
    });

    it("refuses a hello of another fleet than its path's with 403 wrong_fleet", async () => {
      await expectProblem(await hello(object(vector.handshake.hello), OTHER), 403, 'wrong_fleet');
    });

    it('checks the object type before the fleet', async () => {
      await expectProblem(await hello(object('accept'), OTHER), 400, 'unexpected_object_type');
    });

    it.each(['hello', 'hello-expired', 'hello-to-worker', 'hello-unknown-signer'])(
      'answers the vector hello %s 503 fleet_link_down: it checks structure, not signatures or freshness',
      async (name) => {
        await expectProblem(await hello(object(name)), 503, 'fleet_link_down');
      },
    );
  });

  describe('POST /v1/fleets/{fleetId}/sessions/frames', () => {
    const path = frames(FLEET);
    const frame = (body: BodyInit) => post(path, SESSION_FRAME, body);
    const frameSides = new Set(['finish', 'requests', 'responses']);
    const steps = vector.cases
      .filter(({ side }) => frameSides.has(side))
      .flatMap(({ steps }) => steps);
    const malformed = new Set(
      steps.filter((s) => s.expect === 'malformed_frame').map((s) => s.object),
    );
    const parsed = [...new Set(steps.map((s) => s.object))].filter((name) => !malformed.has(name));

    it.each([...malformed])(
      'refuses the vector frame %s with 400 malformed_frame',
      async (name) => {
        await expectProblem(await frame(object(name)), 400, 'malformed_frame');
      },
    );

    it.each(parsed)('answers the vector frame %s 503 fleet_link_down', async (name) => {
      await expectProblem(await frame(object(name)), 503, 'fleet_link_down');
    });

    it.each([
      ['an empty body', new Uint8Array(0)],
      ['a hello', object(vector.handshake.hello)],
    ])('refuses %s with 400 malformed_frame', async (_, body) => {
      await expectProblem(await frame(body), 400, 'malformed_frame');
    });

    it('refuses a declared length over the bound without waiting for the body', async () => {
      for (const length of [MAXIMUM_FRAME + 1, 2 ** 53, '9'.repeat(400)]) {
        const res = await post(path, SESSION_FRAME, stalledBody(), {
          'content-length': String(length),
        });
        await expectProblem(res, 413, 'body_too_large');
      }
    });

    it('refuses an undeclared body streamed past the bound with 413 body_too_large', async () => {
      const chunk = 64 * 1024;
      const body = new Uint8Array(Math.ceil((2 * MAXIMUM_FRAME) / chunk) * chunk);
      await expectProblem(await frame(chunked(body, chunk)), 413, 'body_too_large');
    });

    it(`reads a body of ${MAXIMUM_FRAME} bytes, and refuses one more with 413 body_too_large`, async () => {
      // Not frames: the bound is checked on the bytes, before the structure.
      await expectProblem(await frame(new Uint8Array(MAXIMUM_FRAME)), 400, 'malformed_frame');
      await expectProblem(await frame(new Uint8Array(MAXIMUM_FRAME + 1)), 413, 'body_too_large');
    });
  });

  describe('the operator status', () => {
    /** That `res` is the status, uncached, listing exactly the target's two fleets. */
    async function expectStatus(res: Response) {
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toMatch(/^application\/json/);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const binding = expect.stringMatching(/^(bound|unbound)$/);
      const status = (await res.json()) as { fleets?: unknown };
      const fleets = Array.isArray(status.fleets)
        ? [...(status.fleets as { id?: unknown }[])].sort(byId)
        : status.fleets;
      expect({ ...status, fleets }).toStrictEqual({
        neuron: { version: target.version ?? expect.any(String) },
        engine: { commit: pin.commit },
        fleets: [FLEET, OTHER].sort().map((id) => ({ id, link: 'down' })),
        limits: { address: binding, addressSignIn: binding, fleetSignIn: binding },
        metrics: binding,
      });
    }

    const operator = target.operator;
    if (operator.kind === 'separate') {
      it('is served on its own listener', async () => {
        await expectStatus(await operator.status());
      });

      it.each(['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'])(
        'is answered on the edge by %s exactly as an unknown path, whatever it presents',
        async (method) => {
          const expected = await unknownPath(method);
          expect(expected.status).toBe(404);
          for (const headers of [
            ...(operator.token === undefined
              ? []
              : [{ authorization: `Bearer ${operator.token}` }]),
            {},
            { authorization: 'Bearer ' },
            { authorization: `Bearer ${'B'.repeat(48)}` },
            { authorization: `Basic ${btoa(`operator:${'B'.repeat(48)}`)}` },
            { authorization: `Bearer ${'A'.repeat(10 * 1024)}` },
          ]) {
            expect(await snapshot(await fetch(STATUS, { method, headers }))).toStrictEqual(
              expected,
            );
          }
        },
      );
      return;
    }

    const TOKEN = operator.token;
    const asOperator = (headers: Record<string, string> = {}) => ({
      headers: { authorization: `Bearer ${TOKEN}`, ...headers },
    });

    it('answers the token with the status, uncached', async () => {
      await expectStatus(await fetch(STATUS, asOperator()));
    });

    it('takes the Bearer scheme in any case', async () => {
      for (const scheme of ['bearer', 'BEARER', 'bEaReR']) {
        const res = await fetch(STATUS, { headers: { authorization: `${scheme} ${TOKEN}` } });
        expect(res.status).toBe(200);
      }
    });

    it('answers HEAD with the token as GET, without a body', async () => {
      const res = await fetch(STATUS, { method: 'HEAD', ...asOperator() });
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.text()).toBe('');
    });

    it.each([
      ['no header', {}],
      ['an empty header', { authorization: '' }],
      ['Basic', { authorization: `Basic ${btoa(`operator:${TOKEN}`)}` }],
      ['Bearer with no token', { authorization: 'Bearer ' }],
      ['the scheme alone', { authorization: 'Bearer' }],
      ['the token alone', { authorization: TOKEN }],
      ['a wrong token', { authorization: `Bearer ${'B'.repeat(48)}` }],
      ['the token in another case', { authorization: `Bearer ${otherCase(TOKEN)}` }],
      ['the token less a character', { authorization: `Bearer ${TOKEN.slice(0, -1)}` }],
      ['the token with its last character changed', { authorization: `Bearer ${changed(TOKEN)}` }],
      ['two spaces before the token', { authorization: `Bearer  ${TOKEN}` }],
      ['a tab before the token', { authorization: `Bearer\t${TOKEN}` }],
      [
        'a space within the token',
        { authorization: `Bearer ${TOKEN.slice(0, 9)} ${TOKEN.slice(9)}` },
      ],
      ['the token twice', { authorization: `Bearer ${TOKEN}, Bearer ${TOKEN}` }],
      ['a 10 KB header', { authorization: `Bearer ${'A'.repeat(10 * 1024)}` }],
      ['the token in another header', { 'x-operator-token': TOKEN, 'proxy-authorization': TOKEN }],
      ['the token as a cookie', { cookie: `token=${TOKEN}; authorization=Bearer ${TOKEN}` }],
    ])('answers %s exactly as an unknown path', async (_, headers) => {
      const expected = await unknownPath();
      expect(expected.status).toBe(404);
      expect(await snapshot(await fetch(STATUS, { headers }))).toStrictEqual(expected);
    });

    it('answers the token in the query string exactly as an unknown path', async () => {
      const expected = await unknownPath();
      for (const query of [
        `?token=${TOKEN}`,
        `?access_token=${TOKEN}`,
        `?authorization=${TOKEN}`,
      ]) {
        expect(await snapshot(await fetch(`${STATUS}${query}`))).toStrictEqual(expected);
      }
    });

    it.each(['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'])(
      'answers %s, even with the token, exactly as an unknown path, never 405',
      async (method) => {
        const expected = await unknownPath(method);
        expect(expected.status).toBe(404);
        const res = await fetch(STATUS, { method, ...asOperator() });
        expect(await snapshot(res)).toStrictEqual(expected);
      },
    );

    it('answers HEAD without the token exactly as an unknown path', async () => {
      const expected = await unknownPath('HEAD');
      expect(expected.status).toBe(404);
      expect(await snapshot(await fetch(STATUS, { method: 'HEAD' }))).toStrictEqual(expected);
    });

    it('answers a POST with the token without reading its body', async () => {
      const res = await fetch(STATUS, { method: 'POST', body: stalledBody(), ...asOperator() });
      expect(await snapshot(res)).toStrictEqual(await unknownPath('POST'));
    });

    it.each([
      [`${STATUS}/`],
      ['/v1/operator'],
      ['/v1/operator/'],
      ['/v1/operator/Status'],
      ['/v1/operator/statu%73'],
      ['/V1/operator/status'],
    ])('answers %s, with the token, exactly as an unknown path', async (path) => {
      expect(await snapshot(await fetch(path, asOperator()))).toStrictEqual(await unknownPath());
    });
  });

  describe.skipIf(target.limits === undefined)('the address limit', () => {
    it(
      'refuses a burst from one address with 429 rate_limited and Retry-After, never the health check or the document',
      { timeout: 30_000 },
      async () => {
        const { addressBurst, withAddress } = target.limits as AddressLimit;
        const from = (address: string, path: string, init?: RequestInit) =>
          target.fetch(withAddress(request(path, init), address));
        const address = '192.0.2.77';
        const answers = new Map<number, number>();
        let refused: Response | undefined;
        for (let i = 0; i < addressBurst; i++) {
          const res = await from(address, responder(FLEET));
          answers.set(res.status, (answers.get(res.status) ?? 0) + 1);
          if (res.status === 429) refused ??= res;
          else await expectProblem(res, 503, 'fleet_link_down');
          const health = await from(address, '/health');
          expect(health.status).toBe(200);
          expect((await from(address, '/openapi.json')).status).toBe(200);
          await expectProblem(
            await from(address, '/health', { method: 'POST' }),
            405,
            'method_not_allowed',
          );
        }
        expect(answers.get(429)).toBeGreaterThan(0);
        expect(refused?.headers.get('retry-after')).toBe('10');
        await expectProblem(refused as Response, 429, 'rate_limited');
        // Another address keeps its own allowance.
        await expectProblem(await from('192.0.2.78', responder(FLEET)), 503, 'fleet_link_down');
      },
    );
  });
}

/** Orders fleets by their id, as Array.prototype.sort orders text. */
function byId(a: { id?: unknown }, b: { id?: unknown }): number {
  const [x, y] = [String(a.id), String(b.id)];
  return x < y ? -1 : x > y ? 1 : 0;
}

/** `token` with every letter in the other case. */
function otherCase(token: string): string {
  return token.replaceAll(/[A-Za-z]/g, (c) =>
    c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase(),
  );
}

/** `token` with its last character changed. */
function changed(token: string): string {
  const last = token.at(-1) === '1' ? '2' : '1';
  return `${token.slice(0, -1)}${last}`;
}
