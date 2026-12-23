// The generic binary's two listeners: the public one, serving core's edge (http.ts), and the
// operator's, on loopback, serving its status and metrics (operator.ts). The public edge is built
// without the operator status, so it answers that path as one it does not serve.
//
// The client's address is its socket's peer, or, from a peer the operator trusts as a proxy, the
// address X-Forwarded-For gives by core's rule (forwardedClientAddress). With no proxy trusted, a
// request from loopback is most likely from a proxy on the same host, whose clients then share one
// address allowance; the first such request is logged once, by the setting's name alone.
//
// Each listener bounds how long a request may take to arrive: its headers within HEADERS_TIMEOUT_MS
// and all of it within REQUEST_TIMEOUT_MS, checked every CONNECTIONS_CHECKING_INTERVAL_MS. An idle
// connection is kept KEEP_ALIVE_TIMEOUT_MS, Node's own default: a proxy in front should keep its
// idle connections to the binary no longer. Headers are bounded by Node's maxHeaderSize, 16 KiB.
//
// The public listener holds no more than `maxConnections` connections at once: one past them is
// closed as it is accepted, and counted in http_errors_total as connection_cap. There is no cap
// per client: a connection's client is known only from its requests, and behind a proxy every
// connection has the proxy's peer, so a cap per peer would be one cap for every client.
//
// Shutting down, both listeners stop taking connections and close those with no request being
// answered on them, even one yet to send its first; the rest have the grace to finish.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import {
  createApp,
  forwardedClientAddress,
  type HttpError,
  httpBodyBytesHeld,
  httpErrorsTotal,
  isLoopbackAddress,
  type MetricRegistry,
  type NeuronConfig,
  operatorStatusBody,
  type RateLimits,
  type TrustedProxies,
} from '@cerebryte-neuron/core';
import { serveEdge, type SocketEnv } from './http.js';
import { operatorHandler } from './operator.js';
import type { ListenAddress } from './settings.js';

const HEADERS_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 60_000;
const KEEP_ALIVE_TIMEOUT_MS = 5_000;
const CONNECTIONS_CHECKING_INTERVAL_MS = 1_000;

export interface NeuronOptions {
  readonly config: NeuronConfig;
  readonly listen: ListenAddress;
  readonly operatorListen: ListenAddress;
  readonly trustedProxies: TrustedProxies;
  /** The edge's limits: the binary gives each its starting allowance (limits.ts). */
  readonly limits: RateLimits;
  /** Where the edge and the server count, and what the operator listener serves. */
  readonly metrics: MetricRegistry;
  /** The most connections the public listener holds at once. */
  readonly maxConnections: number;
}

/** A running Neuron. */
export interface Neuron {
  /** Where the public listener listens. */
  readonly address: AddressInfo;
  /** Where the operator listener listens. */
  readonly operatorAddress: AddressInfo;
  /**
   * Stops taking connections, lets the requests in flight finish for up to `graceMs`, then closes
   * every connection left; resolves once both listeners are closed.
   */
  close(graceMs: number): Promise<void>;
}

/** Starts both listeners; rejects, leaving neither open, should either fail to listen. */
export async function startNeuron(options: NeuronOptions): Promise<Neuron> {
  const { config, trustedProxies, limits, metrics } = options;
  let warned = false;
  const app = createApp(config, metrics, {
    limits,
    clientAddress: (c) => {
      const env: Partial<SocketEnv> | undefined = c.env;
      const peer = env?.peer;
      if (
        !warned &&
        trustedProxies.blocks.length === 0 &&
        peer !== undefined &&
        isLoopbackAddress(peer)
      ) {
        warned = true;
        console.error(
          'neuron_config_warning',
          'NEURON_TRUSTED_PROXIES',
          'unset while a request came from loopback: clients behind a proxy share one allowance',
        );
      }
      return forwardedClientAddress(peer, c.req.raw.headers.get('x-forwarded-for'), trustedProxies);
    },
  });
  let closing = false;
  const edge = listener();
  edge.maxConnections = options.maxConnections;
  const count = (error: HttpError) => metrics.increment(httpErrorsTotal, { error });
  edge.on('drop', () => count('connection_cap'));
  const served = serveEdge(edge, (request, env) => app.fetch(request, env), {
    count,
    closing: () => closing,
    held: (bytes) => metrics.set(httpBodyBytesHeld, bytes, {}),
  });
  const bound = {
    limits: { address: 'bound', addressSignIn: 'bound', fleetSignIn: 'bound' },
    metrics: 'bound',
  } as const;
  const operator = listener();
  const operatorConnections = new Map<Socket, { answering: number }>();
  operator.on('connection', (socket: Socket) => {
    operatorConnections.set(socket, { answering: 0 });
    socket.once('close', () => operatorConnections.delete(socket));
  });

  try {
    await listen(edge, options.listen);
    await listen(operator, options.operatorListen);
  } catch (error) {
    await Promise.all([edge, operator].map(stop));
    throw error;
  }
  const operatorAddress = operator.address() as AddressInfo;
  const handle = operatorHandler(operatorStatusBody(config, bound), metrics, operatorAddress);
  operator.on('request', (incoming: IncomingMessage, res: ServerResponse) => {
    const connection = operatorConnections.get(incoming.socket);
    if (connection) {
      connection.answering++;
      res.once('close', () => connection.answering--);
    }
    handle(incoming, res);
  });

  return {
    address: edge.address() as AddressInfo,
    operatorAddress,
    async close(graceMs) {
      closing = true;
      const timer = setTimeout(() => {
        for (const server of [edge, operator]) server.closeAllConnections();
      }, graceMs);
      const stopped = Promise.all([edge, operator].map(stop));
      served.closeIdle();
      for (const [socket, { answering }] of operatorConnections) {
        if (answering === 0) socket.destroy();
      }
      await stopped;
      clearTimeout(timer);
    },
  };
}

/** An HTTP server with the listeners' bounds. */
function listener(): Server {
  const server = createServer({
    headersTimeout: HEADERS_TIMEOUT_MS,
    requestTimeout: REQUEST_TIMEOUT_MS,
    connectionsCheckingInterval: CONNECTIONS_CHECKING_INTERVAL_MS,
  });
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  return server;
}

/**
 * Listens; rejects should it fail to. A server that fails once listening, as when it cannot
 * accept a connection for want of file descriptors, logs its error's code and goes on.
 */
function listen(server: Server, { host, port }: ListenAddress): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      server.on('error', (error) => console.error('neuron_server_error', errorCode(error)));
      resolve();
    });
  });
}

/** The system's code of `error`, such as EADDRINUSE, or `unknown`: never its message. */
export function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : 'unknown';
}

/** Closes `server`: it takes no more connections, and its idle ones close now. */
function stop(server: Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
    server.closeIdleConnections();
  });
}
