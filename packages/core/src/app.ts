// Neuron's HTTP API: the health check, the OpenAPI document, and the relay's client-facing edge,
// which mirrors the engine's session operations (docs/spec/session.md, "Over the API") under
// /v1/fleets/{fleetId} (cerebryte-neuron#1, "Client side").
//
// The edge is internet-facing and fails closed. A request is checked in this order, and refused at
// the first check it fails: its address's allowance, for every path but the health check and the
// document; the path is one Neuron serves; its fleet is in the allowlist, or else it gets exactly
// the answer an unknown path gets, and nothing is kept for it; the method; the media type; the
// declared size; for a hello, its address's and then its fleet's sign-in allowance, before the body
// is read; the size, before the body is read past it; the structure. A request that passes every
// check is answered 503 fleet_link_down until the coordinator link exists. Nothing in a request is
// trusted, echoed or logged: Neuron routes ciphertext, and the fleet's verifiers check it all again.
//
// The rate limits resist abuse and are never authority (src/limits/limiter.ts): a limiter that
// fails lets the request through, and is counted. The address limit comes before the fleet check,
// so its refusal says nothing of which fleets are served.
//
// Every answer is counted once it is given, through the deployment's metrics sink: by operation,
// status and reason, with the time taken and the body bytes read, and a failure of the edge itself
// by its error's class. Counting never changes an answer, and a sink that fails loses only its
// sample.
//
// The operator status (cerebryte-neuron#1, "Single-fleet or multi-fleet") answers only a request
// that presents the operator token. Every other request to its path, by any method, is answered
// and counted exactly as an unknown path, so that no one without the token can tell it is there;
// only the address limit, which comes before every path, answers first. It is the edge's one
// operator surface, and it only reads: the fleet allowlist is configuration, never an API.
//
// An invalid operator token switches the status off, rather than the edge: it is taken as no
// token, so the status answers no one, its own value included, and the relay goes on. The edge
// logs the setting's name once as it is built, never its value, and counts every request it
// answers meanwhile, on every path, so that any dashboard shows it.
import { createRoute, OpenAPIHono, type RouteConfig, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { errorName } from './error-name.js';
import { FLEET_ID_PATTERN, type FleetConfig, type NeuronConfig, parseConfig } from './config.js';
import { clientAddressKey } from './limits/address.js';
import { type GuardedLimiter, guardedLimits, noLimits, type RateLimits } from './limits/limiter.js';
import {
  edgeBodyBytesTotal,
  edgeConfigErrorsTotal,
  edgeInternalErrorsTotal,
  edgeLimitErrorsTotal,
  type EdgeOperation,
  edgeRejectsTotal,
  edgeRequestSeconds,
  edgeRequestsTotal,
  type EdgeSetting,
  edgeStatuses,
  errorClass,
  type ErrorClass,
} from './metrics/catalogue.js';
import { discardMetrics, guardedSink, type MetricsSink } from './metrics/sink.js';
import { operatorCheck, operatorToken } from './operator.js';
import { type EdgeReason, problem, problemResponses } from './problem.js';
import { toHex } from './protocol/bytes.js';
import {
  MAXIMUM_FRAME_LENGTH,
  parseOwnedSessionFrame,
  SessionFrameError,
} from './protocol/session-frame.js';
import { parseSignedObject, SignedObjectRejection } from './protocol/signed-object.js';
import { ENGINE_COMMIT, VERSION } from './version.js';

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
  responses: problemResponses(['rate_limited', 'not_found', 'fleet_link_down']),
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
    'rate_limited',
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
    'rate_limited',
    'not_found',
    'unsupported_media_type',
    'body_too_large',
    'body_unreadable',
    'malformed_frame',
    'fleet_link_down',
  ]),
});

/**
 * Whether the deployment binds a limit or a metrics sink; an unbound one limits or records
 * nothing.
 */
const binding = z.enum(['bound', 'unbound']);
export type Binding = z.infer<typeof binding>;

const operatorStatus = z.object({
  neuron: z.object({ version: z.string().openapi({ description: "Neuron's version." }) }),
  engine: z.object({
    commit: z
      .string()
      .regex(/^[0-9a-f]{40}$/)
      .openapi({ description: 'The engine commit whose specification Neuron is built against.' }),
  }),
  fleets: z
    .array(
      z.object({
        id: z.string().regex(FLEET_ID_PATTERN),
        link: z.enum(['down']).openapi({
          description:
            "The fleet's coordinator link; always `down` until the link exists. More states will be added.",
        }),
      }),
    )
    .openapi({ description: 'Every fleet the allowlist lists, in its order.' }),
  limits: z.object({ address: binding, addressSignIn: binding, fleetSignIn: binding }).openapi({
    description: "Whether each of the edge's rate limits is bound; one unbound limits nothing.",
  }),
  metrics: binding.openapi({
    description: 'Whether a metrics sink is bound; without one nothing is recorded.',
  }),
});

const OPERATOR_STATUS_PATH = '/v1/operator/status';

const operatorStatusRoute = createRoute({
  method: 'get',
  path: OPERATOR_STATUS_PATH,
  operationId: 'getOperatorStatus',
  summary: "Read the deployment's status",
  description:
    "For the operator of this Neuron, with its operator token. Says nothing of any request or client, and holds no counter: the metrics are kept by the deployment's metrics sink. Any request without the token, by any method, is answered 404 `not_found`, exactly as a path Neuron does not serve.",
  security: [{ operatorToken: [] }],
  responses: {
    200: {
      description: 'The status',
      headers: {
        'Cache-Control': { description: 'Always `no-store`.', schema: { type: 'string' } },
      },
      content: { 'application/json': { schema: operatorStatus } },
    },
    ...problemResponses(['rate_limited']),
  },
});

const documentConfig = {
  openapi: '3.1.0',
  info: {
    title: 'Cerebryte Neuron',
    version: VERSION,
    description: [
      "Neuron relays a fleet's sessions between its clients and its coordinator, and sees ciphertext and routing metadata only. Every refusal is a JSON `Problem` whose `reason` is a stable code, as the engine's.",
      'Any path not listed here, any path naming a fleet this Neuron does not serve, and the operator status asked without its token, is answered 404 `not_found`, identically. A listed path asked with another method is answered 405 `method_not_allowed`, with `Allow`, but for the operator status, which answers it as an unknown path. A failure of Neuron itself is answered 500 `internal_error`.',
      'Every path but `/health` and `/openapi.json`, listed or not, may be answered 429 `rate_limited`, with `Retry-After`, before anything else is checked, when its address has made too many requests; a hello also when its address or its fleet has sent too many hellos.',
    ].join('\n\n'),
  },
};

type Edge = {
  Variables: {
    fleet: FleetConfig;
    /** What the request is counted as: `not_found` until it reaches a path the edge serves. */
    operation: EdgeOperation;
    /** Why the edge refused it, once it has. */
    reason: EdgeReason;
    /** The body bytes read, once reading began. */
    bodyBytes: number;
    /** What failed, once the edge itself has. */
    error: ErrorClass;
    /** The edge's limits, unable to fail it. */
    limits: Record<keyof RateLimits, GuardedLimiter>;
    /** The client's address as its limits key it, or undefined when it has none; never recorded. */
    addressKey: string | undefined;
    /** How many rate limit checks failed and let the request through, once one has. */
    limitErrors: number;
  };
};
type EdgeContext = Context<Edge>;

/**
 * The relay operations, each documented by its route, counted as its operation and answered by its
 * handler.
 */
const relayOperations: readonly [
  RouteConfig,
  EdgeOperation,
  (c: EdgeContext) => Promise<Response>,
][] = [
  // Admission goes in each handler, once the engine specifies the relay token and relay-sign-in
  // (cerebryte#93 to #96): after the edge checks, and before anything reaches the fleet's link.
  [responderRoute, 'responder', async (c) => refuse(c, 'fleet_link_down')],
  [openSessionRoute, 'hello', openSession],
  [exchangeFrameRoute, 'frame', exchangeFrame],
];

/** What a target gives the edge besides its configuration and its metrics sink. */
export interface EdgeOptions {
  /** The edge's rate limits; none when not given. */
  readonly limits?: RateLimits;
  /**
   * The client's address as the target knows it; the address limits are skipped for a request it
   * gives none for, or one that is not an address, and when it throws.
   */
  readonly clientAddress?: (c: Context) => string | undefined;
  /** The operator status; when not given, its path answers no one. */
  readonly operator?: OperatorOptions;
}

/** What the operator status needs from the target. */
export interface OperatorOptions extends StatusBindings {
  /**
   * The operator token, from the deployment's secret store; undefined leaves the status answering
   * no one, and so does an invalid one, which the edge logs by the setting's name as it is built
   * and counts in edge_config_errors_total for every request it answers.
   */
  readonly token: string | undefined;
}

/** What the operator status says of the deployment's bindings. */
export interface StatusBindings {
  /** Which of the edge's rate limits the deployment binds. */
  readonly limits: Readonly<Record<keyof RateLimits, Binding>>;
  /** Whether the deployment binds a metrics sink. */
  readonly metrics: Binding;
}

/** The operator status's body. */
export type OperatorStatus = z.infer<typeof operatorStatus>;

/**
 * The operator status's body for `config` and `bindings`, as the edge serves it, for a target that
 * serves it on a listener of its own. It holds nothing of a request, so it is made once.
 */
export function operatorStatusBody(
  config: NeuronConfig,
  { limits, metrics }: StatusBindings,
): OperatorStatus {
  return {
    neuron: { version: VERSION },
    engine: { commit: ENGINE_COMMIT },
    fleets: [...config.fleets.values()].map(({ id }) => ({ id, link: 'down' as const })),
    limits: { ...limits },
    metrics,
  };
}

/** The edge's API, recording its metrics through `metrics`. */
export function createApp(
  config: NeuronConfig,
  metrics: MetricsSink = discardMetrics,
  { limits = noLimits, clientAddress = () => undefined, operator }: EdgeOptions = {},
) {
  const sink = guardedSink(metrics);
  const guarded = guardedLimits(limits);
  const token = operatorToken(operator?.token);
  const isOperator = operatorCheck(token.token);
  const configErrors: readonly EdgeSetting[] = token.invalid ? ['operator_token'] : [];
  // The setting's name only, never its value. The generic binary's operator keeps this line; the
  // Worker stores no log, so its metrics count every request answered meanwhile.
  for (const setting of configErrors) console.error('neuron_config_error', setting);
  // There is no metrics endpoint here: on Cloudflare the metrics are in Analytics Engine, and the
  // generic binary serves them, and its status, on its loopback listener, never on the edge.
  const status = operator && operatorStatusBody(config, operator);
  // Routes on the path exactly as received, never percent-decoded, so each path has one spelling.
  const app = new OpenAPIHono<Edge>({ getPath: (request) => new URL(request.url).pathname });
  app.notFound((c) => refuse(c, 'not_found'));
  app.onError((error, c) => {
    // The error's name only: its message or stack could carry what a request sent. The generic
    // binary's operator keeps this line; the Worker stores no log, so its metrics count the class.
    console.error('neuron_internal_error', errorName(error));
    c.set('error', errorClass(error));
    return refuse(c, 'internal_error');
  });

  // Around everything else, so every answer is counted, a refusal and a failure included.
  app.use(async (c, next) => {
    const started = performance.now();
    c.set('operation', 'not_found');
    await next();
    record(sink, c, (performance.now() - started) / 1000, configErrors);
  });

  // The address limit, before the fleet check, so that its refusal says nothing of which fleets
  // are served and an unknown path spends the allowance as any other does. The health check and
  // the document answer everyone alike and cost little, so they are not limited.
  app.use(async (c, next) => {
    c.set('limits', guarded);
    if (c.req.path !== '/health' && c.req.path !== '/openapi.json') {
      const key = clientAddressKey(clientAddressOf(c, clientAddress));
      c.set('addressKey', key);
      if (!(await admits(c, 'address', key))) return refuse(c, 'rate_limited');
    }
    await next();
  });

  // The fleet check, before any method, media type or body is looked at. A fleet it does not
  // serve stops here, before its path's operation is known, so it is counted as an unknown path.
  app.use('/v1/fleets/*', async (c, next) => {
    const fleet = config.fleets.get(c.req.path.split('/')[3] ?? '');
    if (!fleet) return refuse(c, 'not_found');
    c.set('fleet', fleet);
    await next();
  });

  const served: (readonly [path: string, method: string, operation: EdgeOperation])[] = [
    ['/health', 'GET', 'health'],
    ['/openapi.json', 'GET', 'openapi'],
    ...relayOperations.map(
      ([route, operation]) => [routePath(route), route.method.toUpperCase(), operation] as const,
    ),
  ];
  for (const [path, , operation] of served) {
    app.use(path, async (c, next) => {
      c.set('operation', operation);
      await next();
    });
  }

  app.openapi(healthRoute, (c) => c.json({ status: 'ok' as const }, 200));
  app.doc31('/openapi.json', documentConfig);
  for (const [route, , handle] of relayOperations) {
    app.openAPIRegistry.registerPath(route);
    app.on(route.method.toUpperCase(), routePath(route), handle);
  }
  app.openAPIRegistry.registerComponent('securitySchemes', 'operatorToken', {
    type: 'http',
    scheme: 'bearer',
    description:
      "The deployment's operator token, from its secret store: 43 to 512 base64url characters, or 64 to 512 hex digits.",
  });
  app.openAPIRegistry.registerPath(operatorStatusRoute);
  // Every method, so that a wrong one is answered as an unknown path rather than 405. HEAD is
  // asked as GET, and answered without its body. The token is checked first, for every request,
  // so a wrong method or a missing status takes as long as a wrong token.
  app.all(OPERATOR_STATUS_PATH, async (c) => {
    const authorized = await isOperator(c.req.raw.headers.get('authorization'));
    const method = c.req.method;
    if (!status || (method !== 'GET' && method !== 'HEAD') || !authorized) {
      return refuse(c, 'not_found');
    }
    c.set('operation', 'operator_status');
    return c.json(status, 200, { 'cache-control': 'no-store' });
  });
  // A listed path asked with a method it does not take; after the routes, so it sees only those.
  for (const [path, method] of served) {
    app.all(path, (c) => refuse(c, 'method_not_allowed', method));
  }

  return app;
}

/** The OpenAPI 3.1 document the app serves at /openapi.json, committed as openapi/neuron.openapi.json. */
export function openApiDocument() {
  return createApp(parseConfig('{"fleets":[]}')).getOpenAPI31Document(documentConfig);
}

/** The route's path as Hono spells it, a parameter as `:name`. */
function routePath(route: RouteConfig): string {
  return route.path.replaceAll(/\{(\w+)\}/g, ':$1');
}

/** The refusal for `reason`, kept on the context to be counted. */
function refuse(c: EdgeContext, reason: EdgeReason, allow?: string): Response {
  c.set('reason', reason);
  return problem(reason, allow);
}

/**
 * Counts an answered request, and each setting that was invalid and switched off as it was, every
 * label from the catalogue's closed sets: nothing it sent. Its samples come first, then the
 * request as one record, for a sink that keeps one per request.
 */
function record(
  sink: MetricsSink,
  c: EdgeContext,
  seconds: number,
  configErrors: readonly EdgeSetting[],
): void {
  const operation = c.get('operation');
  const code = String(c.res.status);
  const status = (edgeStatuses as readonly string[]).includes(code) ? code : 'other';
  sink.increment(edgeRequestsTotal, { operation, status });
  const reason = c.get('reason');
  if (reason !== undefined) sink.increment(edgeRejectsTotal, { operation, reason });
  const error = c.get('error');
  if (error !== undefined) sink.increment(edgeInternalErrorsTotal, { operation, error });
  const limitErrors = c.get('limitErrors');
  if (limitErrors !== undefined) sink.increment(edgeLimitErrorsTotal, { operation }, limitErrors);
  for (const setting of configErrors) sink.increment(edgeConfigErrorsTotal, { setting });
  sink.observe(edgeRequestSeconds, seconds, { operation });
  const bytes = c.get('bodyBytes');
  if (bytes !== undefined) sink.increment(edgeBodyBytesTotal, { operation }, bytes);
  sink.request?.({
    operation,
    status,
    ...(reason === undefined ? {} : { reason }),
    seconds,
    bodyBytes: bytes ?? 0,
    ...(error === undefined ? {} : { error }),
    ...(limitErrors === undefined ? {} : { limitErrors }),
    ...(configErrors.length === 0 ? {} : { configErrors }),
  });
}

/** Counts a rate limit check that failed and let the request through. */
function countLimitError(c: EdgeContext): void {
  c.set('limitErrors', (c.get('limitErrors') ?? 0) + 1);
}

/**
 * The client's address as the target gives it, or undefined. A target that throws, or gives
 * something other than text, fails the check, which is counted: the address limits are then
 * skipped, never the request failed.
 */
function clientAddressOf(c: EdgeContext, clientAddress: (c: Context) => unknown): unknown {
  let address: unknown;
  try {
    address = clientAddress(c);
  } catch {
    address = null;
  }
  if (address === undefined || typeof address === 'string') return address;
  countLimitError(c);
  return undefined;
}

/**
 * Whether `limit` lets the request on: true when it has no key to limit by, and when its limiter
 * failed, which is counted.
 */
async function admits(
  c: EdgeContext,
  limit: keyof RateLimits,
  key: string | undefined,
): Promise<boolean> {
  if (key === undefined) return true;
  const outcome = await c.get('limits')[limit](key);
  if (outcome === 'failed') countLimitError(c);
  return outcome !== 'refused';
}

/**
 * Whether a hello may be read. Until the engine specifies relay-sign-in, the hello is the only
 * compute an unauthenticated caller can ask for, so it takes the sign-in limits: its address's,
 * then its fleet's, so a refused address spends nothing of its fleet's allowance.
 */
async function signInAdmits(c: EdgeContext): Promise<boolean> {
  return (
    (await admits(c, 'addressSignIn', c.get('addressKey'))) &&
    (await admits(c, 'fleetSignIn', c.get('fleet').id))
  );
}

async function openSession(c: EdgeContext): Promise<Response> {
  const body = await readBody(c, SIGNED_OBJECT, MAXIMUM_HELLO_LENGTH, signInAdmits);
  if (typeof body === 'string') return refuse(c, body);
  let header;
  try {
    ({ header } = parseSignedObject(body));
  } catch (error) {
    if (error instanceof SignedObjectRejection && isParseReason(error.reason)) {
      return refuse(c, error.reason);
    }
    throw error;
  }
  if (header.objectType !== 'session-hello') return refuse(c, 'unexpected_object_type');
  if (uuidText(header.fleetId) !== c.get('fleet').id) return refuse(c, 'wrong_fleet');
  return refuse(c, 'fleet_link_down');
}

async function exchangeFrame(c: EdgeContext): Promise<Response> {
  const body = await readBody(c, SESSION_FRAME, MAXIMUM_FRAME_LENGTH);
  if (typeof body === 'string') return refuse(c, body);
  try {
    // The body is the edge's own buffer, so it is parsed in place rather than copied again.
    parseOwnedSessionFrame(body);
  } catch (error) {
    if (error instanceof SessionFrameError) return refuse(c, error.reason);
    throw error;
  }
  return refuse(c, 'fleet_link_down');
}

/** The smallest buffer a body is read into, once its first byte arrives. */
const INITIAL_BODY_CAPACITY = 64 << 10;

/**
 * The request's body, once its media type is `mediaType`, or the reason it is refused: at most
 * `maximum` bytes, and exactly its Content-Length when it declares one. A declared length over
 * `maximum` is refused before anything is read; then the request is refused rate_limited, still
 * unread, unless `admit` lets it on; a body that runs past its limit is refused as soon as it
 * does, and one that ends short of its declared length once it ends.
 *
 * Memory follows the bytes received, never the length declared: nothing is allocated before the
 * first byte, and the buffer starts at 64 KiB and doubles, up to the declared length or `maximum`,
 * so it holds at most twice what has arrived, and three times while it grows. A complete declared
 * body ends in one buffer of exactly its length. Every body is copied into the edge's own buffer,
 * never kept as a chunk the stream gave, so the edge can parse it in place. The bytes read, a chunk
 * that ran past the limit included, are kept on the context to be counted.
 */
async function readBody(
  c: EdgeContext,
  mediaType: string,
  maximum: number,
  admit?: (c: EdgeContext) => Promise<boolean>,
): Promise<Uint8Array | EdgeReason> {
  const request = c.req.raw;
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
  if (admit && !(await admit(c))) return 'rate_limited';
  if (!request.body) return declared ? 'body_unreadable' : new Uint8Array(0);
  const limit = declared ?? maximum;
  let body = new Uint8Array(0);
  let length = 0;
  let received = 0;
  const reader = request.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) return 'body_unreadable';
      received += value.length;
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
    c.set('bodyBytes', received);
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
