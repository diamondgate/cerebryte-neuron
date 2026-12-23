// The operator listener: the deployment's read-only status and its metrics, on a loopback address
// alone (cerebryte-neuron#1, "Single-fleet or multi-fleet": status and metrics are read-only, and
// on the generic binary behind a loopback listener). Loopback is its gate, so it takes no token;
// the public listener never serves either, and answers the edge's status path as one it does not
// have. Neither says anything of a request or a client.
//
//   GET /status    the status, as the Worker's edge serves it to its operator token
//   GET /metrics   every metric, in the Prometheus text format, version 0.0.4
//
// Anything else is answered 404, with no body, as is any request whose Host is not the listener's
// own address and port, or localhost and its port, either without the port when it is 80: a page elsewhere in a browser on the host, its
// name rebound to loopback, reaches the listener with its own name as the Host, and is refused.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  encodePrometheusText,
  type MetricRegistry,
  type OperatorStatus,
} from '@cerebryte-neuron/core';

/** The handler of the operator listener bound to the address given, serving `status` and `metrics`. */
export function operatorHandler(
  status: OperatorStatus,
  metrics: MetricRegistry,
  { address, family, port }: AddressInfo,
) {
  const statusBody = JSON.stringify(status);
  const host = family === 'IPv6' ? `[${address}]` : address;
  const hosts = new Set([`${host}:${port}`, `localhost:${port}`]);
  // A client leaves out the port the scheme defaults to.
  if (port === 80) for (const name of [host, 'localhost']) hosts.add(name);
  return (incoming: IncomingMessage, res: ServerResponse): void => {
    res.setHeader('cache-control', 'no-store');
    if (!hosts.has(incoming.headers.host?.toLowerCase() ?? '')) {
      res.statusCode = 404;
      res.end();
    } else if (incoming.method === 'GET' && incoming.url === '/status') {
      send(res, 'application/json', statusBody);
    } else if (incoming.method === 'GET' && incoming.url === '/metrics') {
      const text = encodePrometheusText(metrics.snapshot(Date.now() / 1000));
      send(res, 'text/plain; version=0.0.4; charset=utf-8', text);
    } else {
      res.statusCode = 404;
      res.end();
    }
  };
}

function send(res: ServerResponse, type: string, body: string): void {
  res.setHeader('content-type', type);
  res.end(body);
}
