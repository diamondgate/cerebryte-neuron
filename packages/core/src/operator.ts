// The operator token: the one secret Neuron's own API takes, guarding the read-only operator status
// (cerebryte-neuron#1, "Single-fleet or multi-fleet": "read-only status and metrics sit behind an
// operator token"). It is the deployment's, from its secret store, never its configuration. It
// grants nothing but reading that status: it is not admission, and no fleet's verifier knows it.
//
// An invalid token is taken as none: it leaves the status answering no one, its own value
// included, and the edge counts it, rather than failing to start. A secret store may take a
// value without the deployment's own check of it, and a mistyped token must not stop the relay.
//
// The token is checked by its SHA-256, the configured one hashed once, and the two digests compared
// in constant time, so the comparison neither stops at the first differing byte nor tells the
// token's length. Every check does the same work, one digest and one comparison, whether a token
// is configured or not and whatever the request presented, so its time tells neither. Nothing here
// ever puts the token, or what a request presented, in an error, a log line or a metric.
import { ConfigError } from './config.js';

/** The fewest characters a token has: 43 base64url characters hold 256 random bits. */
const MINIMUM_OPERATOR_TOKEN_LENGTH = 43;

/** The fewest digits a token written in hex alone has: 64 hold 256 random bits. */
const MINIMUM_HEX_OPERATOR_TOKEN_LENGTH = 64;

/** The most characters a token has, configured or presented; a longer one is never hashed. */
const MAXIMUM_OPERATOR_TOKEN_LENGTH = 512;

const TOKEN = new RegExp(
  `^[A-Za-z0-9_-]{${MINIMUM_OPERATOR_TOKEN_LENGTH},${MAXIMUM_OPERATOR_TOKEN_LENGTH}}$`,
);
const HEX = /^[0-9A-Fa-f]+$/;

/** A presented token as RFC 6750 spells one (section 2.1, b64token). */
const B64TOKEN = /^[A-Za-z0-9._~+/-]+=*$/;

/**
 * What a check hashes, and compares against, in place of a token it does not have. Fixed, since a
 * Worker may not make random values as it starts; its space makes it no valid token, so it never
 * matches one, and every check that uses it is refused whatever the comparison gives.
 */
const STAND_IN = 'no operator token'.padEnd(MINIMUM_OPERATOR_TOKEN_LENGTH, '.');

/**
 * The operator token as the deployment gives it: undefined when it gives none, which leaves the
 * operator status answering no one. A token given must be 43 to 512 base64url characters, or 64
 * to 512 when every one is a hex digit, with nothing else, whitespace included. Throws ConfigError,
 * never quoting the value, when it is not.
 */
export function parseOperatorToken(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new ConfigError('operator token is not text');
  if (!TOKEN.test(value)) {
    throw new ConfigError(
      `operator token is not ${MINIMUM_OPERATOR_TOKEN_LENGTH} to ${MAXIMUM_OPERATOR_TOKEN_LENGTH} base64url characters`,
    );
  }
  if (HEX.test(value) && value.length < MINIMUM_HEX_OPERATOR_TOKEN_LENGTH) {
    throw new ConfigError(
      `operator token in hex is shorter than ${MINIMUM_HEX_OPERATOR_TOKEN_LENGTH} digits`,
    );
  }
  return value;
}

/** The operator token the deployment gives, as the edge takes it. */
export interface OperatorToken {
  /** The token; undefined when the deployment gives none, or one that is invalid. */
  readonly token: string | undefined;
  /** Whether the deployment gives a token that is invalid, and so taken as none. */
  readonly invalid: boolean;
}

/** The operator token `value` gives, read as parseOperatorToken does, an invalid one as none. */
export function operatorToken(value: unknown): OperatorToken {
  try {
    return { token: parseOperatorToken(value), invalid: false };
  } catch {
    return { token: undefined, invalid: true };
  }
}

/** Whether an Authorization header holds the operator token. */
export type OperatorCheck = (authorization: string | null) => Promise<boolean>;

/**
 * The check for `token`, validated as parseOperatorToken does; one that passes nothing when there
 * is no token, or an invalid one, which is checked exactly as none. It takes an Authorization
 * header of the `Bearer` scheme, in any case (RFC 9110, section 11.1), one space and the token,
 * and nothing else; a header longer than any token could make is refused unread. Each check hashes
 * once and compares once: what was presented, or the stand-in when nothing well-formed was,
 * against the token's digest, or the stand-in's when there is no valid token.
 */
export function operatorCheck(token: string | undefined): OperatorCheck {
  const configured = operatorToken(token).token;
  const expected = sha256(configured ?? STAND_IN);
  // Awaited by each check, so a failure is seen there; this only keeps it from going unhandled.
  expected.catch(() => undefined);
  return async (authorization) => {
    const presented = bearerToken(authorization);
    try {
      const equal = constantTimeEqual(await sha256(presented ?? STAND_IN), await expected);
      return equal && presented !== undefined && configured !== undefined;
    } catch {
      // A digest that fails passes nothing, and is answered as any wrong token is: a 500 would
      // tell a caller without the token that the path exists.
      return false;
    }
  };
}

/** The token an Authorization header presents, or undefined when it presents none. */
function bearerToken(authorization: string | null): string | undefined {
  const scheme = 'bearer ';
  if (
    authorization === null ||
    authorization.length > scheme.length + MAXIMUM_OPERATOR_TOKEN_LENGTH ||
    authorization.slice(0, scheme.length).toLowerCase() !== scheme
  ) {
    return undefined;
  }
  const presented = authorization.slice(scheme.length);
  return B64TOKEN.test(presented) ? presented : undefined;
}

async function sha256(text: string): Promise<Uint8Array> {
  return new Uint8Array(
    await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)),
  );
}

/**
 * Whether `a` and `b` hold the same bytes, taking the same time whichever bytes differ. Their
 * lengths are not secret: the operator check gives it two SHA-256 digests.
 */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return difference === 0;
}
