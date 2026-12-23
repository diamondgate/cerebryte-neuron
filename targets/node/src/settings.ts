// The generic binary's configuration, from its environment alone (12-factor), with the Cloudflare
// Worker's names and formats where the two share a setting. Every value is public: the binary
// takes no secret, since its operator listener is gated by loopback rather than a token.
//
//   NEURON_FLEETS            required: the fleet allowlist, the JSON the Worker's var takes
//   NEURON_LISTEN            the public listener, an IP address and a port; 127.0.0.1:8080, behind
//                            a TLS proxy on the same host, when unset
//   NEURON_OPERATOR_LISTEN   the operator listener, a loopback address and a port; 127.0.0.1:9090
//                            when unset
//   NEURON_TRUSTED_PROXIES   the proxies trusted to forward the client's address, as addresses
//                            and CIDR blocks separated by commas; none when unset
//   NEURON_MAX_CONNECTIONS   the most connections the public listener holds at once, an integer
//                            from 1 to 16384; 1024 when unset
//
// A setting that is empty is taken as unset. An invalid one is refused by name, never quoting its
// value, so that the binary does not start (fail closed).
import {
  canonicalAddress,
  ConfigError,
  isLoopbackAddress,
  type NeuronConfig,
  parseConfig,
  parseTrustedProxies,
  type TrustedProxies,
} from '@cerebryte-neuron/core';

/** Where a listener listens. */
export interface ListenAddress {
  /** An IP address, IPv6 without its brackets. */
  readonly host: string;
  /** 0 for one the system picks. */
  readonly port: number;
}

export interface Settings {
  readonly config: NeuronConfig;
  readonly listen: ListenAddress;
  readonly operatorListen: ListenAddress;
  readonly trustedProxies: TrustedProxies;
  /** The most connections the public listener holds at once. */
  readonly maxConnections: number;
}

const DEFAULT_LISTEN = '127.0.0.1:8080';
const DEFAULT_OPERATOR_LISTEN = '127.0.0.1:9090';
const DEFAULT_MAX_CONNECTIONS = '1024';
const MAXIMUM_MAX_CONNECTIONS = 16_384;

/** The settings `env` gives; throws ConfigError, naming the setting, for one that is invalid. */
export function readSettings(env: Readonly<Record<string, string | undefined>>): Settings {
  const setting = (name: string) => (env[name] === '' ? undefined : env[name]);
  const fleets = setting('NEURON_FLEETS');
  if (fleets === undefined) throw new ConfigError('NEURON_FLEETS is not set');
  const config = named('NEURON_FLEETS', () => parseConfig(fleets));
  const listen = listenAddress('NEURON_LISTEN', setting('NEURON_LISTEN') ?? DEFAULT_LISTEN);
  const operatorListen = listenAddress(
    'NEURON_OPERATOR_LISTEN',
    setting('NEURON_OPERATOR_LISTEN') ?? DEFAULT_OPERATOR_LISTEN,
  );
  if (!isLoopbackAddress(operatorListen.host)) {
    throw new ConfigError(
      'NEURON_OPERATOR_LISTEN is not a loopback address (127.0.0.0/8 or ::1): the operator listener is never public',
    );
  }
  const trustedProxies = named('NEURON_TRUSTED_PROXIES', () =>
    parseTrustedProxies(setting('NEURON_TRUSTED_PROXIES')),
  );
  const connections = setting('NEURON_MAX_CONNECTIONS') ?? DEFAULT_MAX_CONNECTIONS;
  const maxConnections = Number(connections);
  // Each connection costs memory past the body budget (http.ts), so the cap is bounded too.
  if (!/^[1-9][0-9]{0,4}$/.test(connections) || maxConnections > MAXIMUM_MAX_CONNECTIONS) {
    throw new ConfigError('NEURON_MAX_CONNECTIONS is not an integer from 1 to 16384');
  }
  return { config, listen, operatorListen, trustedProxies, maxConnections };
}

/** What `parse` gives, its ConfigError prefixed with the setting's name. */
function named<T>(name: string, parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    if (error instanceof ConfigError) throw new ConfigError(`${name}: ${error.message}`);
    throw error;
  }
}

/**
 * An IPv4 address and a port, as 127.0.0.1:8080, or an IPv6 address in brackets and a port, as
 * [::1]:8080. A host name is refused: what it resolves to can change under the binary.
 */
function listenAddress(name: string, text: string): ListenAddress {
  const match = /^(?:\[([0-9A-Fa-f:.]+)\]|([0-9.]+)):(0|[1-9][0-9]{0,4})$/.exec(text);
  const bracketed = match?.[1];
  const host = bracketed ?? match?.[2];
  const port = Number(match?.[3]);
  if (
    host === undefined ||
    canonicalAddress(host) === undefined ||
    (bracketed !== undefined && !bracketed.includes(':')) ||
    port > 65_535
  ) {
    throw new ConfigError(
      `${name} is not an IP address and a port, as 127.0.0.1:8080 or [::1]:8080`,
    );
  }
  return { host, port };
}
