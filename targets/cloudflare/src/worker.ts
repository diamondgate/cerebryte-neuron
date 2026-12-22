import { createApp } from '@cerebryte-neuron/core';

export default { fetch: createApp().fetch } satisfies ExportedHandler<Env>;
