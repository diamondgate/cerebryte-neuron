// Neuron's rate limits on Cloudflare: each is a Workers rate limiting binding (cerebryte-neuron#1,
// "Cloudflare only"), configured in wrangler.jsonc. Cloudflare counts each binding apart in each of
// its locations, and eventually consistently, so a limit is approximate; the core's limits resist
// abuse and are never authority, so that is enough.
import { allowAll, type RateLimiter } from '@cerebryte-neuron/core';

/** A limiter backed by `binding`, or one that refuses nothing when the deployment binds none. */
export function bindingLimiter(binding: RateLimit | undefined): RateLimiter {
  if (!binding) return allowAll;
  return { take: async (key) => (await binding.limit({ key })).success };
}
