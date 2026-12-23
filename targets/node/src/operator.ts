// The operator listener: the deployment's read-only status and its metrics, on a loopback address
// alone (cerebryte-neuron#1, "Single-fleet or multi-fleet": status and metrics are read-only, and
// on the generic binary behind a loopback listener). Loopback is its gate, so it takes no token;
// the public listener never serves either, and answers the edge's status path as one it does not
// have. Neither says anything of a request or a client.
//
//   GET /status    the status, as the Worker's edge serves it to its operator token
//   GET /metrics   every metric, in the Prometheus text format, version 0.0.4
//
// Anything else is answered 404, with no body.
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  encodePrometheusText,
  type MetricRegistry,
  type OperatorStatus,
} from '@cerebryte-neuron/core';

/** The operator listener's handler, serving `status` and `metrics`. */
export function operatorHandler(status: OperatorStatus, metrics: MetricRegistry) {
  const statusBody = JSON.stringify(status);
  return (incoming: IncomingMessage, res: ServerResponse): void => {
    res.setHeader('cache-control', 'no-store');
    if (incoming.method === 'GET' && incoming.url === '/status') {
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
