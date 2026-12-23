// The generic binary: `node dist/main.js`, configured by its environment alone (settings.ts).
//
// An invalid setting stops it before it listens, exiting 1 with the setting's name and what is
// wrong, never its value; so does a listener that cannot listen, by its error's code. It logs, on
// stdout, the number of fleets it serves and where each listener listens, and nothing else of its
// configuration. On SIGTERM or SIGINT it stops taking connections, lets the requests in flight
// finish for up to SHUTDOWN_GRACE_MS, closes what is left, and exits 0; a second signal while it
// stops exits 1 at once.
import { ConfigError, MetricRegistry, neuronCatalogue } from '@cerebryte-neuron/core';
import type { AddressInfo } from 'node:net';
import { startingLimits } from './limits.js';
import { errorCode, startNeuron } from './server.js';
import { readSettings, type Settings } from './settings.js';

/** How long the requests in flight have to finish once the binary is asked to stop. */
const SHUTDOWN_GRACE_MS = 5_000;

let settings: Settings;
try {
  settings = readSettings(process.env);
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  console.error('neuron_config_error', error.message);
  process.exit(1);
}

const metrics = new MetricRegistry(neuronCatalogue, Date.now() / 1000);
let neuron;
try {
  neuron = await startNeuron({
    ...settings,
    limits: startingLimits(() => performance.now()),
    metrics,
  });
} catch (error) {
  console.error('neuron_listen_error', errorCode(error));
  process.exit(1);
}

console.log('neuron_fleets', settings.config.fleets.size);
console.log('neuron_listening', 'public', where(neuron.address));
console.log('neuron_listening', 'operator', where(neuron.operatorAddress));

let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    if (stopping) process.exit(1);
    stopping = true;
    console.log('neuron_stopping', signal);
    void neuron.close(SHUTDOWN_GRACE_MS).then(() => {
      process.exitCode = 0;
    });
  });
}

/** A listener's address as host:port, an IPv6 host in brackets. */
function where({ address, family, port }: AddressInfo): string {
  return family === 'IPv6' ? `[${address}]:${port}` : `${address}:${port}`;
}
