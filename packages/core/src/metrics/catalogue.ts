// Every metric Neuron records, compiled in (cerebryte-neuron#1, "Observability"). Only what Neuron
// does today has a family; link, sign-in, admission, replay and push families come with those
// features. A label value is never a fleet id, an address, a path or anything a request carried:
// each family counts across every fleet this Neuron serves.
import { errorName } from '../error-name.js';
import { edgeProblems, type EdgeReason } from '../problem.js';
import { defineFamily } from './family.js';

/**
 * What the edge was asked: one of the paths it serves, or `not_found` for any other. A path that
 * names a fleet this Neuron does not serve is `not_found` too, exactly as an unknown path, never
 * the operation its path spells: the metrics must not tell the two apart, since the edge's answer
 * does not. So is a request its address's limit refused, since that comes before the fleet check.
 * `operator_status` is a request that presented the operator token; any other request to that
 * path is `not_found`, as its answer is.
 */
export const edgeOperations = [
  'health',
  'openapi',
  'responder',
  'hello',
  'frame',
  'operator_status',
  'not_found',
] as const;
export type EdgeOperation = (typeof edgeOperations)[number];

/** The statuses the edge answers with; `other` for any other, which would be a defect. */
export const edgeStatuses = [
  ...new Set(['200', ...Object.values(edgeProblems).map(([status]) => String(status))]),
  'other',
] as const;

/** The edge's reasons; `other` for a reason the catalogue does not list. */
export const edgeReasons = [
  ...(Object.keys(edgeProblems) as EdgeReason[]),
  'other',
] as const satisfies readonly (EdgeReason | 'other')[];

/**
 * What failed when the edge itself did: the class of error a standard runtime throws, or `other`
 * for any other, an error that names itself included. Never a name the thrown value chose, so
 * nothing a request or a library made up becomes a label value.
 */
export const errorClasses = [
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'EvalError',
  'URIError',
  'AggregateError',
  'DOMException',
  'other',
] as const;
export type ErrorClass = (typeof errorClasses)[number];

/**
 * The class of a thrown value, never throwing. A DOMException is `DOMException` whatever its name,
 * which says only what went wrong (`AbortError`, `DataError`, ...); any other value is classed by
 * its errorName, and a name outside the set, or a value that is not an Error, is `other`.
 */
export function errorClass(error: unknown): ErrorClass {
  try {
    if (error instanceof DOMException) return 'DOMException';
  } catch {
    // A proxy whose prototype cannot be read: not one of the runtime's own errors.
    return 'other';
  }
  const name = errorName(error);
  return (errorClasses as readonly string[]).includes(name) ? (name as ErrorClass) : 'other';
}

/**
 * The settings the edge switches off, rather than failing to start, when the deployment gives one
 * that is invalid: the operator token, which leaves the operator status answering no one.
 */
export const edgeSettings = ['operator_token'] as const;
export type EdgeSetting = (typeof edgeSettings)[number];

export const edgeRequestsTotal = defineFamily(
  'edge_requests_total',
  'counter',
  'Requests the edge answered, by operation and status.',
  { labels: { operation: edgeOperations, status: edgeStatuses } },
);

export const edgeRejectsTotal = defineFamily(
  'edge_rejects_total',
  'counter',
  'Requests the edge refused, by operation and reason.',
  { labels: { operation: edgeOperations, reason: edgeReasons } },
);

export const edgeRequestSeconds = defineFamily(
  'edge_request_seconds',
  'summary',
  'Time the edge took to answer, by operation.',
  { unit: 'seconds', labels: { operation: edgeOperations } },
);

export const edgeBodyBytesTotal = defineFamily(
  'edge_body_bytes_total',
  'counter',
  'Body bytes the edge read, by operation.',
  { unit: 'bytes', labels: { operation: edgeOperations } },
);

export const edgeInternalErrorsTotal = defineFamily(
  'edge_internal_errors_total',
  'counter',
  'Failures of the edge itself, answered 500 internal_error, by operation and error.',
  { labels: { operation: edgeOperations, error: errorClasses } },
);

export const edgeLimitErrorsTotal = defineFamily(
  'edge_limit_errors_total',
  'counter',
  'Rate limit checks that failed and let the request through, by operation.',
  { labels: { operation: edgeOperations } },
);

export const edgeConfigErrorsTotal = defineFamily(
  'edge_config_errors_total',
  'counter',
  'Requests answered while a setting was invalid and switched off, by setting.',
  { labels: { setting: edgeSettings } },
);

/**
 * Why a target's HTTP server refused a connection's request, or closed it, before the edge could
 * answer: a Content-Length it cannot frame a body by, a request that ended part way, one too slow
 * to arrive, headers too large, a connection reset, a connection past the server's cap, a body
 * made to wait for room in what the server holds of all bodies at once, or anything else it could
 * not parse. Only a
 * target that parses HTTP itself, as the generic binary does, records it.
 */
export const httpErrors = [
  'content_length',
  'incomplete',
  'timeout',
  'header_overflow',
  'reset',
  'connection_cap',
  'body_budget',
  'other',
] as const;
export type HttpError = (typeof httpErrors)[number];

export const httpErrorsTotal = defineFamily(
  'http_errors_total',
  'counter',
  'Requests the HTTP server refused, cut short or made to wait before the edge answered them, by error.',
  { labels: { error: httpErrors } },
);

/**
 * The body bytes a target's HTTP server holds for the edge at the moment, against its budget for
 * them all; only a target that parses HTTP itself records it.
 */
export const httpBodyBytesHeld = defineFamily(
  'http_body_bytes_held',
  'gauge',
  'Body bytes the HTTP server holds for requests the edge is reading or has yet to answer.',
  { unit: 'bytes' },
);

/**
 * One answered request, as the edge's families count it, for a sink that keeps a record per
 * request rather than per sample. Every value is from the families' closed sets.
 */
export interface AnsweredRequest {
  readonly operation: EdgeOperation;
  /** One of edgeStatuses. */
  readonly status: string;
  /** Why the edge refused it; absent when it did not. */
  readonly reason?: EdgeReason;
  readonly seconds: number;
  /** The body bytes read; 0 when none were. */
  readonly bodyBytes: number;
  /** What failed, when the edge itself did and answered 500 internal_error; absent otherwise. */
  readonly error?: ErrorClass;
  /** How many of its rate limit checks failed and let it through; absent when none did. */
  readonly limitErrors?: number;
  /** The settings invalid, and switched off, as it was answered; absent when none were. */
  readonly configErrors?: readonly EdgeSetting[];
}

/** Neuron's catalogue, besides the registry's own bookkeeping families. */
export const neuronCatalogue = [
  edgeRequestsTotal,
  edgeRejectsTotal,
  edgeRequestSeconds,
  edgeBodyBytesTotal,
  edgeInternalErrorsTotal,
  edgeLimitErrorsTotal,
  edgeConfigErrorsTotal,
  httpErrorsTotal,
  httpBodyBytesHeld,
] as const;
