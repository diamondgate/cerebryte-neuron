import { createApp, parseConfig } from '@cerebryte-neuron/core';
import { env } from 'cloudflare:workers';

// The fleet allowlist, parsed once per isolate as it starts: an invalid one throws here, so the
// Worker does not start and answers nothing (fail closed).
const app = createApp(parseConfig(env.NEURON_FLEETS));

export default { fetch: app.fetch } satisfies ExportedHandler<Env>;
