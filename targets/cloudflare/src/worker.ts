import { createApp, parseConfig } from '@cerebryte-neuron/core';
import { env } from 'cloudflare:workers';
import { bindingLimiter } from './limits.js';
import { analyticsEngineSink } from './metrics.js';

// The fleet allowlist, parsed once per isolate as it starts: an invalid one throws here, so the
// Worker does not start and answers nothing (fail closed). Metrics go to Analytics Engine when the
// deployment binds a dataset, and nowhere when it does not; each rate limit is a binding, and
// limits nothing when it is not bound.
//
// The client's address is CF-Connecting-IP, which Cloudflare sets to the address it saw. A zone
// setting that rewrites it, as Pseudo IPv4 set to overwrite headers may, changes what the address
// limits count by.
//
// The operator token is the Worker secret NEURON_OPERATOR_TOKEN, set with `wrangler secret put`
// and never in wrangler.jsonc. Without it the operator status answers no one; an invalid one
// throws here too. It is not declared as a required secret, since that would refuse a deploy
// without it, so `wrangler types` does not list it.
const secrets: Env & { readonly NEURON_OPERATOR_TOKEN?: string } = env;
const bound = (binding: object | undefined) => (binding ? 'bound' : 'unbound');

const app = createApp(parseConfig(env.NEURON_FLEETS), analyticsEngineSink(env.NEURON_METRICS), {
  limits: {
    address: bindingLimiter(env.NEURON_LIMIT_ADDRESS),
    addressSignIn: bindingLimiter(env.NEURON_LIMIT_ADDRESS_SIGN_IN),
    fleetSignIn: bindingLimiter(env.NEURON_LIMIT_FLEET_SIGN_IN),
  },
  clientAddress: (c) => c.req.header('cf-connecting-ip'),
  operator: {
    token: secrets.NEURON_OPERATOR_TOKEN,
    limits: {
      address: bound(env.NEURON_LIMIT_ADDRESS),
      addressSignIn: bound(env.NEURON_LIMIT_ADDRESS_SIGN_IN),
      fleetSignIn: bound(env.NEURON_LIMIT_FLEET_SIGN_IN),
    },
    metrics: bound(env.NEURON_METRICS),
  },
});

export default { fetch: app.fetch } satisfies ExportedHandler<Env>;
