// The port the edge's rate limits go through (cerebryte-neuron#1, "Abuse resistance"): by the
// client's address for every request but the health check and the document, and by address and by
// fleet for each hello, the only compute an unauthenticated caller can ask for. Each limit is its
// own limiter, so a target gives each its own allowance: the Cloudflare Worker a rate limiting
// binding, the generic binary a tokenBucket.
//
// The limits resist abuse; they are never authority. Admission and the fleet's verifiers decide
// control, so a limit that lets too much through costs capacity, never control. That is why a
// limiter that fails lets the request through: failing closed would let one broken limiter refuse
// every caller, turning a fault into an outage. Each failure is counted, and the first is logged
// by its error's name alone.
import { errorName } from '../error-name.js';

/** One limit, on whatever its caller keys it by. */
export interface RateLimiter {
  /**
   * Takes one request from `key`'s allowance: true when it may go on, false when the allowance is
   * spent. A refused take spends nothing.
   */
  take(key: string): Promise<boolean>;
}

/** The edge's limits, each its own limiter with its own allowance. */
export interface RateLimits {
  /** Every request but /health and /openapi.json, by the client's address. */
  readonly address: RateLimiter;
  /** Each hello, by the client's address. */
  readonly addressSignIn: RateLimiter;
  /** Each hello, by the fleet its path names. */
  readonly fleetSignIn: RateLimiter;
}

/** The starting allowances (cerebryte-neuron#1, "Abuse resistance"); wrangler.jsonc sets the same. */
export const STARTING_RATE_LIMITS = {
  address: { limit: 120, periodSeconds: 60 },
  addressSignIn: { limit: 10, periodSeconds: 60 },
  fleetSignIn: { limit: 120, periodSeconds: 60 },
} as const satisfies Record<keyof RateLimits, { limit: number; periodSeconds: number }>;

/** The most keys an in-memory limit holds at once, to start with. */
export const STARTING_MAXIMUM_KEYS = 65_536;

/** A limiter that refuses nothing, for a deployment that sets no limit. */
export const allowAll: RateLimiter = { take: async () => true };

/** No limits at all. */
export const noLimits: RateLimits = {
  address: allowAll,
  addressSignIn: allowAll,
  fleetSignIn: allowAll,
};

/** What a guarded take came to. */
export type LimitOutcome = 'allowed' | 'refused' | 'failed';

/** A limiter that cannot fail its caller. */
export type GuardedLimiter = (key: string) => Promise<LimitOutcome>;

/**
 * `limits`, each made unable to fail its caller: a take that throws, rejects or answers anything
 * but a boolean is `failed`, and the edge lets that request through. The first failure is logged
 * by its error's name alone, since its message could carry the key; later ones are not, so a
 * broken limiter cannot flood the logs.
 */
export function guardedLimits(limits: RateLimits): Record<keyof RateLimits, GuardedLimiter> {
  let logged = false;
  const fail = (name: string): LimitOutcome => {
    if (!logged) {
      logged = true;
      console.error('neuron_rate_limit_error', name);
    }
    return 'failed';
  };
  const guard =
    (limiter: RateLimiter): GuardedLimiter =>
    async (key) => {
      let allowed: unknown;
      try {
        allowed = await limiter.take(key);
      } catch (error) {
        return fail(errorName(error));
      }
      if (typeof allowed !== 'boolean') return fail(errorName(allowed));
      return allowed ? 'allowed' : 'refused';
    };
  return {
    address: guard(limits.address),
    addressSignIn: guard(limits.addressSignIn),
    fleetSignIn: guard(limits.fleetSignIn),
  };
}
