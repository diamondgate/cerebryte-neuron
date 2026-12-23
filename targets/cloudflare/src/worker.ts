import { createApp, parseConfig } from '@cerebryte-neuron/core';
import { env } from 'cloudflare:workers';
import { bindingLimiter } from './limits.js';
import { analyticsEngineSink } from './metrics.js';

// The edge, built from the Worker's bindings once as the isolate starts: an invalid fleet
// allowlist throws there, so the Worker does not start and answers nothing (fail closed), and
// Cloudflare refuses the upload. An invalid operator token does not: `wrangler secret put` uploads
// a version without that startup check, so a token that failed it would take the whole relay down.
// It switches off the operator status alone, which then answers no one, and every request is
// counted in edge_config_errors_total while it lasts. Metrics go to Analytics Engine when the
// deployment binds a dataset, and nowhere when it does not; each rate limit is a binding, and
// limits nothing when it is not bound.
//
// A change to the bindings alone, a `wrangler secret put` or a deploy that changes only vars, may
// keep a running isolate and hand its requests the new bindings without starting it again. So
// each request compares the bindings the edge was built from with its own, each value by string
// equality and each binding by identity, and builds the edge again when one differs: a rotated
// or deleted token, a fleet taken off the allowlist, or a binding added or removed takes effect
// on the next request. A rebuild starts the edge's first-failure log lines afresh; the rate limits
// count in their bindings and the metrics in Analytics Engine, so neither is reset. A request
// already being answered finishes on the edge it began on.
//
// Should a rebuild find the fleet allowlist invalid, which Cloudflare's own check of the upload
// should have prevented, every request on those bindings throws its ConfigError, quoting no value,
// and Cloudflare answers it as a Worker that failed: the edge it replaced is never served again.
//
// The client's address is CF-Connecting-IP, which Cloudflare sets to the address it saw. A zone
// setting that rewrites it, as Pseudo IPv4 set to overwrite headers may, changes what the address
// limits count by.
//
// The operator token is the Worker secret NEURON_OPERATOR_TOKEN, set with `wrangler secret put`
// and never in wrangler.jsonc. Without it, or with an invalid one, the operator status answers no
// one. It is not declared as a required secret, since that would refuse a deploy without it, so
// `wrangler types` does not list it.

/** What the edge is built from: every binding it reads. */
function inputsOf(bindings: Env) {
  const secrets: Env & { readonly NEURON_OPERATOR_TOKEN?: string } = bindings;
  return {
    fleets: bindings.NEURON_FLEETS,
    token: secrets.NEURON_OPERATOR_TOKEN,
    metrics: bindings.NEURON_METRICS,
    address: bindings.NEURON_LIMIT_ADDRESS,
    addressSignIn: bindings.NEURON_LIMIT_ADDRESS_SIGN_IN,
    fleetSignIn: bindings.NEURON_LIMIT_FLEET_SIGN_IN,
  };
}
type Inputs = ReturnType<typeof inputsOf>;
type Serve = ExportedHandlerFetchHandler<Env>;

const bound = (binding: object | undefined) => (binding ? 'bound' : 'unbound');

/** The edge built from `inputs`; throws ConfigError, quoting no value, for an invalid allowlist. */
function build(inputs: Inputs): Serve {
  const app = createApp(parseConfig(inputs.fleets), analyticsEngineSink(inputs.metrics), {
    limits: {
      address: bindingLimiter(inputs.address),
      addressSignIn: bindingLimiter(inputs.addressSignIn),
      fleetSignIn: bindingLimiter(inputs.fleetSignIn),
    },
    clientAddress: (c) => c.req.header('cf-connecting-ip'),
    operator: {
      token: inputs.token,
      limits: {
        address: bound(inputs.address),
        addressSignIn: bound(inputs.addressSignIn),
        fleetSignIn: bound(inputs.fleetSignIn),
      },
      metrics: bound(inputs.metrics),
    },
  });
  return app.fetch;
}

/** Whether `a` and `b` are the same bindings: each value equal, each binding the same object. */
function same(a: Inputs, b: Inputs): boolean {
  return (Object.keys(a) as (keyof Inputs)[]).every((key) => a[key] === b[key]);
}

/** The edge for `inputs`, or, for an invalid allowlist, one that throws what building it threw. */
function rebuild(inputs: Inputs): Serve {
  try {
    return build(inputs);
  } catch (error) {
    return () => {
      throw error;
    };
  }
}

let built = inputsOf(env);
let serve = build(built);

export default {
  fetch(request, bindings, ctx) {
    const inputs = inputsOf(bindings);
    if (!same(inputs, built)) {
      built = inputs;
      serve = rebuild(inputs);
    }
    return serve(request, bindings, ctx);
  },
} satisfies ExportedHandler<Env>;
