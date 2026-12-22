// The refusals Neuron's edge makes itself, as the engine's Problem (Sources/CerebryteAPI/openapi.yaml,
// components.schemas.Problem): a JSON object whose `reason` is a stable code. Each reason is one the
// engine's client accepts (1 to 64 lowercase letters, digits and underscores, starting with a
// letter), with the status the engine gives it. A Problem carries its reason alone: nothing from the
// request, and no detail, is ever echoed.
import { z } from '@hono/zod-openapi';

/** Every reason the edge answers, with its status and what it means. */
export const edgeProblems = {
  not_found: [404, 'The path is not one Neuron serves, or names a fleet it does not serve.'],
  method_not_allowed: [405, 'The path does not take this method; `Allow` lists the one it takes.'],
  unsupported_media_type: [415, "The body's `Content-Type` is not the operation's media type."],
  body_too_large: [
    413,
    'The body is longer than the operation takes, or than its `Content-Length`; it was not read past that.',
  ],
  body_unreadable: [
    400,
    'The body could not be read, its `Content-Length` is not a length, or it ended short of that length.',
  ],
  malformed: [400, "The body is not a signed object (the engine's docs/spec/signed-object.md)."],
  protocol_version_below_floor: [400, "The signed object's protocol version is below the floor."],
  unsupported_protocol_version: [400, "The signed object's protocol version is newer than known."],
  signer_list_mismatch: [400, "The signature slots are not the protected header's signer list."],
  unexpected_object_type: [400, 'The signed object is not a `session-hello`.'],
  wrong_fleet: [403, "The hello's fleet is not the fleet its path names."],
  malformed_frame: [
    400,
    'The body is not a session frame (the engine\'s docs/spec/session.md, "Frames").',
  ],
  rate_limited: [
    429,
    'Too many requests from this address or, for a hello, too many hellos from it or to this fleet; `Retry-After` says when to try again.',
  ],
  fleet_link_down: [503, 'The fleet is not connected to Neuron: a hint, never authenticated.'],
  internal_error: [500, 'Neuron failed to answer.'],
} as const satisfies Record<string, readonly [number, string]>;

export type EdgeReason = keyof typeof edgeProblems;

/** As the engine's own 503s: seconds a client waits before trying again. */
export const RETRY_AFTER_SECONDS = 5;

/** Seconds a client over its allowance waits before trying again. */
export const RATE_LIMITED_RETRY_AFTER_SECONDS = 10;

/** Seconds to wait, for a status that says when to try again. */
const retryAfter: Partial<Record<number, number>> = {
  429: RATE_LIMITED_RETRY_AFTER_SECONDS,
  503: RETRY_AFTER_SECONDS,
};

/** The refusal for `reason`, with `Allow` on a 405 and `Retry-After` on a 429 or a 503. */
export function problem(reason: EdgeReason, allow?: string): Response {
  const [status] = edgeProblems[reason];
  const headers = new Headers({ 'content-type': 'application/json' });
  if (status === 405 && allow) headers.set('allow', allow);
  const seconds = retryAfter[status];
  if (seconds !== undefined) headers.set('retry-after', String(seconds));
  return new Response(JSON.stringify({ reason }), { status, headers });
}

/** OpenAPI responses for the refusals an operation can make, one per status, each listing its reasons. */
export function problemResponses(reasons: readonly EdgeReason[]) {
  const byStatus = new Map<number, EdgeReason[]>();
  for (const reason of reasons) {
    const [status] = edgeProblems[reason];
    byStatus.set(status, [...(byStatus.get(status) ?? []), reason]);
  }
  return Object.fromEntries(
    [...byStatus].map(([status, codes]) => [
      status,
      {
        description: codes.map((code) => `\`${code}\`: ${edgeProblems[code][1]}`).join('\n\n'),
        ...(retryAfter[status] === undefined
          ? {}
          : { headers: { 'Retry-After': retryAfterHeader } }),
        content: {
          'application/json': {
            schema: z.object({ reason: z.enum(codes as [EdgeReason, ...EdgeReason[]]) }),
          },
        },
      },
    ]),
  );
}

const retryAfterHeader = {
  description: 'Seconds to wait before trying again.',
  schema: { type: 'integer' as const, format: 'int64' },
};
