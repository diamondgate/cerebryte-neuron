// Neuron's HTTP API: the health check, the OpenAPI document, and the relay's client-facing edge,
// which mirrors the engine's session operations (docs/spec/session.md, "Over the API") under
// /v1/fleets/{fleetId} (cerebryte-neuron#1, "Client side").
//
// The edge is internet-facing and fails closed. A request is checked in this order, and refused at
// the first check it fails: the path is one Neuron serves; its fleet is in the allowlist, or else it
// gets exactly the answer an unknown path gets, and nothing is kept for it; the method; the media
// type; the size, before the body is read past it; the structure. A request that passes every check
// is answered 503 fleet_link_down until the coordinator link exists. Nothing in a request is
// trusted, echoed or logged: Neuron routes ciphertext, and the fleet's verifiers check it all again.
import { createRoute, OpenAPIHono, type RouteConfig, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { FLEET_ID_PATTERN, type FleetConfig, type NeuronConfig, parseConfig } from './config.js';
import { type EdgeReason, problem, problemResponses } from './problem.js';
import { toHex } from './protocol/bytes.js';
import {
  MAXIMUM_FRAME_LENGTH,
  parseOwnedSessionFrame,
  SessionFrameError,
} from './protocol/session-frame.js';
import { parseSignedObject, SignedObjectRejection } from './protocol/signed-object.js';
import { VERSION } from './version.js';

const SIGNED_OBJECT = 'application/vnd.cerebryte.signed-object';
const SESSION_FRAME = 'application/vnd.cerebryte.session-frame';
/** The most a hello may take at the relay (cerebryte-neuron#1, "Abuse resistance"). */
const MAXIMUM_HELLO_LENGTH = 16 << 10;

/** The reasons parseSignedObject can throw: structure only, before any signature is looked at. */
const signedObjectParseReasons = [
  'malformed',
  'protocol_version_below_floor',
  'unsupported_protocol_version',
  'signer_list_mismatch',
] as const satisfies readonly EdgeReason[];

const fleetParams = z.object({
  fleetId: z
    .string()
    .regex(FLEET_ID_PATTERN)
    .openapi({
      param: { name: 'fleetId', in: 'path' },
      description:
        'The fleet, as its UUID in lowercase. A fleet Neuron does not serve is answered as a path it does not have.',
    }),
});
const binaryBody = (mediaType: string, description: string) => ({
  required: true,
  description,
  content: { [mediaType]: { schema: { type: 'string' as const, contentEncoding: 'binary' } } },
});

const healthRoute = createRoute({
  method: 'get',
  path: '/health',
  responses: {
    200: {
      description: 'The service is up',
      content: { 'application/json': { schema: z.object({ status: z.literal('ok') }) } },
    },
  },
});

const responderRoute = createRoute({
  method: 'get',
  path: '/v1/fleets/{fleetId}/sessions/responder',
  operationId: 'getSessionResponder',
  summary: "Name the fleet's session responder",
  description:
    "Relays the engine's `getSessionResponder` to the fleet's coordinator, once the coordinator link exists.",
  request: { params: fleetParams },
  responses: problemResponses(['not_found', 'fleet_link_down']),
});

const openSessionRoute = createRoute({
  method: 'post',
  path: '/v1/fleets/{fleetId}/sessions',
  operationId: 'openSession',
  summary: 'Open a session with the fleet',
  description: `Relays the engine's \`openSession\` to the fleet's coordinator, once the coordinator link exists. Takes a \`session-hello\` of the path's fleet, at most ${MAXIMUM_HELLO_LENGTH} bytes. Neuron checks its structure only; the coordinator checks it in full.`,
  request: {
    params: fleetParams,
    body: binaryBody(
      SIGNED_OBJECT,
      'One signed `session-hello` (the engine\'s docs/spec/session.md, "The hello"), exact bytes.',
    ),
  },
  responses: problemResponses([
    'not_found',
    'unsupported_media_type',
    'body_too_large',
    'body_unreadable',
    ...signedObjectParseReasons,
    'unexpected_object_type',
    'wrong_fleet',
    'fleet_link_down',
  ]),
});

const exchangeFrameRoute = createRoute({
  method: 'post',
  path: '/v1/fleets/{fleetId}/sessions/frames',
  operationId: 'exchangeSessionFrame',
  summary: 'Exchange a session frame with the fleet',
  description:
    "Relays the engine's `exchangeSessionFrame` to the fleet's coordinator, once the coordinator link exists. Takes one frame, at most 4 195 471 bytes. Neuron checks its structure only and never opens it.",
  request: {
    params: fleetParams,
    body: binaryBody(
      SESSION_FRAME,
      'One session frame (the engine\'s docs/spec/session.md, "Frames"), exact bytes.',
    ),
  },
  responses: problemResponses([
    'not_found',
    'unsupported_media_type',
    'body_too_large',
    'body_unreadable',
    'malformed_frame',
    'fleet_link_down',
  ]),
});

const documentConfig = {
  openapi: '3.1.0',
  info: {
    title: 'Cerebryte Neuron',
    version: VERSION,
    description: [
      "Neuron relays a fleet's sessions between its clients and its coordinator, and sees ciphertext and routing metadata only. Every refusal is a JSON `Problem` whose `reason` is a stable code, as the engine's.",
      'Any path not listed here, and any path naming a fleet this Neuron does not serve, is answered 404 `not_found`, identically. A listed path asked with another method is answered 405 `method_not_allowed`, with `Allow`. A failure of Neuron itself is answered 500 `internal_error`.',
    ].join('\n\n'),
  },
};

type Edge = { Variables: { fleet: FleetConfig } };
type EdgeContext = Context<Edge>;

/** The relay operations, each documented by its route and answered by its handler. */
const relayOperations: readonly [RouteConfig, (c: EdgeContext) => Promise<Response>][] = [
  // Admission goes in each handler, once the engine specifies the relay token and relay-sign-in
  // (cerebryte#93 to #96): after the edge checks, and before anything reaches the fleet's link.
  [responderRoute, async () => problem('fleet_link_down')],
  [openSessionRoute, openSession],
  [exchangeFrameRoute, exchangeFrame],
];

export function createApp(config: NeuronConfig) {
  // Routes on the path exactly as received, never percent-decoded, so each path has one spelling.
  const app = new OpenAPIHono<Edge>({ getPath: (request) => new URL(request.url).pathname });
  app.notFound(() => problem('not_found'));
  app.onError((error) => {
    // The error's name only: its message or stack could carry what a request sent.
    console.error('neuron_internal_error', error.name);
    return problem('internal_error');
  });

  // The fleet check, before any method, media type or body is looked at.
  app.use('/v1/fleets/*', async (c, next) => {
    const fleet = config.fleets.get(c.req.path.split('/')[3] ?? '');
    if (!fleet) return problem('not_found');
    c.set('fleet', fleet);
    await next();
  });

  app.openapi(healthRoute, (c) => c.json({ status: 'ok' as const }, 200));
  app.doc31('/openapi.json', documentConfig);
  const methods: [path: string, method: string][] = [
    ['/health', 'GET'],
    ['/openapi.json', 'GET'],
  ];
  for (const [route, handle] of relayOperations) {
    app.openAPIRegistry.registerPath(route);
    const path = route.path.replaceAll(/\{(\w+)\}/g, ':$1');
    const method = route.method.toUpperCase();
    app.on(method, path, handle);
    methods.push([path, method]);
  }
  // A listed path asked with a method it does not take; after the routes, so it sees only those.
  for (const [path, method] of methods) {
    app.all(path, () => problem('method_not_allowed', method));
  }

  return app;
}

/** The OpenAPI 3.1 document the app serves at /openapi.json, committed as openapi/neuron.openapi.json. */
export function openApiDocument() {
  return createApp(parseConfig('{"fleets":[]}')).getOpenAPI31Document(documentConfig);
}

async function openSession(c: EdgeContext): Promise<Response> {
  const body = await readBody(c.req.raw, SIGNED_OBJECT, MAXIMUM_HELLO_LENGTH);
  if (typeof body === 'string') return problem(body);
  let header;
  try {
    ({ header } = parseSignedObject(body));
  } catch (error) {
    if (error instanceof SignedObjectRejection && isParseReason(error.reason)) {
      return problem(error.reason);
    }
    throw error;
  }
  if (header.objectType !== 'session-hello') return problem('unexpected_object_type');
  if (uuidText(header.fleetId) !== c.get('fleet').id) return problem('wrong_fleet');
  return problem('fleet_link_down');
}

async function exchangeFrame(c: EdgeContext): Promise<Response> {
  const body = await readBody(c.req.raw, SESSION_FRAME, MAXIMUM_FRAME_LENGTH);
  if (typeof body === 'string') return problem(body);
  try {
    // The body is the edge's own buffer, so it is parsed in place rather than copied again.
    parseOwnedSessionFrame(body);
  } catch (error) {
    if (error instanceof SessionFrameError) return problem(error.reason);
    throw error;
  }
  return problem('fleet_link_down');
}

/** The smallest buffer a body is read into, once its first byte arrives. */
const INITIAL_BODY_CAPACITY = 64 << 10;

/**
 * The request's body, once its media type is `mediaType`, or the reason it is refused: at most
 * `maximum` bytes, and exactly its Content-Length when it declares one. A declared length over
 * `maximum` is refused before anything is read; a body that runs past its limit is refused as
 * soon as it does, and one that ends short of its declared length once it ends.
 *
 * Memory follows the bytes received, never the length declared: nothing is allocated before the
 * first byte, and the buffer starts at 64 KiB and doubles, up to the declared length or `maximum`,
 * so it holds at most twice what has arrived, and three times while it grows. A complete declared
 * body ends in one buffer of exactly its length. Every body is copied into the edge's own buffer,
 * never kept as a chunk the stream gave, so the edge can parse it in place.
 */
async function readBody(
  request: Request,
  mediaType: string,
  maximum: number,
): Promise<Uint8Array | EdgeReason> {
  if (!hasMediaType(request.headers.get('content-type'), mediaType)) {
    return 'unsupported_media_type';
  }
  const header = request.headers.get('content-length');
  let declared: number | null = null;
  if (header !== null) {
    if (!/^[0-9]+$/.test(header)) return 'body_unreadable';
    declared = Number(header);
    if (!Number.isSafeInteger(declared) || declared > maximum) return 'body_too_large';
  }
  if (!request.body) return declared ? 'body_unreadable' : new Uint8Array(0);
  const limit = declared ?? maximum;
  let body = new Uint8Array(0);
  let length = 0;
  const reader = request.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) return 'body_unreadable';
      const end = length + value.length;
      if (end > limit) return 'body_too_large';
      if (end > body.length) {
        const grown = new Uint8Array(
          Math.min(limit, Math.max(end, 2 * body.length, INITIAL_BODY_CAPACITY)),
        );
        grown.set(body.subarray(0, length));
        body = grown;
      }
      body.set(value, length);
      length = end;
    }
  } catch {
    return 'body_unreadable';
  } finally {
    // Stops a body refused part way, and releases a finished one; neither can fail the answer.
    reader.cancel().catch(() => undefined);
  }
  if (declared !== null && length !== declared) return 'body_unreadable';
  return length === body.length ? body : body.subarray(0, length);
}

/** The media type alone, compared without case; a parameter is refused, since neither type has one. */
function hasMediaType(contentType: string | null, mediaType: string): boolean {
  return contentType !== null && contentType.trim().toLowerCase() === mediaType;
}

function isParseReason(reason: string): reason is (typeof signedObjectParseReasons)[number] {
  return (signedObjectParseReasons as readonly string[]).includes(reason);
}

/** A UUID's 16 bytes in the fleet id's one spelling. */
function uuidText(bytes: Uint8Array): string {
  const hex = toHex(bytes);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}
