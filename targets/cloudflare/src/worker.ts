import { createApp, parseConfig } from '@cerebryte-neuron/core';
import { env } from 'cloudflare:workers';
import { analyticsEngineSink } from './metrics.js';

// The fleet allowlist, parsed once per isolate as it starts: an invalid one throws here, so the
// Worker does not start and answers nothing (fail closed). Metrics go to Analytics Engine when the
// deployment binds a dataset, and nowhere when it does not.
const app = createApp(parseConfig(env.NEURON_FLEETS), analyticsEngineSink(env.NEURON_METRICS));

export default { fetch: app.fetch } satisfies ExportedHandler<Env>;
