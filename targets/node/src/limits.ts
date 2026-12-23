// Neuron's rate limits in the generic binary: each an in-memory token bucket (core's tokenBucket),
// at the starting allowances the Cloudflare Worker's bindings take too, from core's one table,
// STARTING_RATE_LIMITS: every request but /health and /openapi.json, 120 a minute per client
// address; each hello, 10 a minute per address and 120 a minute per fleet.
//
// A bucket holds its allowance at once and refills it evenly over the period, where Cloudflare
// counts in windows of the period: either lets a caller up to twice the allowance across one
// period's length, and neither ever lets more through on average. The counts live in this process
// and start again full when it restarts, and the limits resist abuse, never decide control, so
// that is enough.
import {
  type RateLimits,
  STARTING_MAXIMUM_KEYS,
  STARTING_RATE_LIMITS,
  tokenBucket,
} from '@cerebryte-neuron/core';

/** Each limit at its starting allowance, on `clock`, in milliseconds that never go back. */
export function startingLimits(clock: () => number): RateLimits {
  const bucket = ({ limit, periodSeconds }: { limit: number; periodSeconds: number }) =>
    tokenBucket({
      capacity: limit,
      refillPerSecond: limit / periodSeconds,
      maxKeys: STARTING_MAXIMUM_KEYS,
      clock,
    });
  return {
    address: bucket(STARTING_RATE_LIMITS.address),
    addressSignIn: bucket(STARTING_RATE_LIMITS.addressSignIn),
    fleetSignIn: bucket(STARTING_RATE_LIMITS.fleetSignIn),
  };
}
