// Neuron's metrics on Cloudflare: every answered request is one data point of Workers Analytics
// Engine, written through the NEURON_METRICS binding (cerebryte-neuron#1, "Cloudflare only"). One
// point per request, never one per sample, so what an unauthenticated caller can make the Worker
// write is bounded by its requests. The in-memory registry and its encoders are for the generic
// binary.
//
// One data point per answered request, and nothing else:
//
//   index1   the operation (health, openapi, responder, hello, frame, operator_status or
//            not_found); Analytics Engine samples by it, so each operation is sampled on its own
//   blob1    the operation
//   blob2    the status: the code the edge answered (200, 400, 403, 404, 405, 413, 415, 429, 500
//            or 503), or other
//   blob3    the reason the edge refused it, or "" when it did not
//   blob4    the class of error, when the edge itself failed and answered 500 internal_error
//            (Error, TypeError, ..., DOMException, or other), or "" when it did not
//   double1  1, the request
//   double2  the seconds the edge took to answer
//   double3  the body bytes read, 0 when none were
//   double4  the rate limit checks that failed and let it through, 0 when none did
//   double5  the settings that were invalid and switched off as it was answered, 0 when none
//            were: 1 while the operator token is invalid, the only such setting
//
// The edge's families read from it as, over `neuron_metrics`:
//
//   edge_requests_total     SUM(_sample_interval * double1) ... GROUP BY blob1, blob2
//   edge_rejects_total      SUM(_sample_interval * double1) ... WHERE blob3 != '' GROUP BY blob1, blob3
//   edge_request_seconds    SUM(_sample_interval * double2), its count SUM(_sample_interval * double1)
//   edge_body_bytes_total   SUM(_sample_interval * double3) ... GROUP BY blob1
//   edge_internal_errors_total
//                           SUM(_sample_interval * double1) ... WHERE blob4 != '' GROUP BY blob1, blob4
//   edge_limit_errors_total SUM(_sample_interval * double4) ... GROUP BY blob1
//   edge_config_errors_total
//                           SUM(_sample_interval * double5), its one setting operator_token
//
// Every value is one of the catalogue's closed sets or a number, so no fleet id, address, path or
// body is ever written; the time of each point is Analytics Engine's own. A request whose record
// does not fit the edge's families is dropped unwritten, as the registry drops a sample;
// Analytics Engine has no count of what was dropped. Samples recorded one by one are not written:
// a family recorded outside a request reaches Analytics Engine only once this sink maps it.
import {
  type AnsweredRequest,
  discardMetrics,
  edgeBodyBytesTotal,
  edgeConfigErrorsTotal,
  edgeInternalErrorsTotal,
  edgeLimitErrorsTotal,
  edgeRejectsTotal,
  edgeRequestSeconds,
  edgeRequestsTotal,
  fitSample,
  type MetricsSink,
} from '@cerebryte-neuron/core';

/** A sink writing to `dataset`, or one that records nothing when the deployment binds none. */
export function analyticsEngineSink(dataset: AnalyticsEngineDataset | undefined): MetricsSink {
  if (!dataset) return discardMetrics;
  return {
    increment: () => undefined,
    observe: () => undefined,
    request: (answered) => {
      if (!fits(answered)) return;
      const {
        operation,
        status,
        reason = '',
        seconds,
        bodyBytes,
        error = '',
        limitErrors = 0,
        configErrors = [],
      } = answered;
      dataset.writeDataPoint({
        indexes: [operation],
        blobs: [operation, status, reason, error],
        doubles: [1, seconds, bodyBytes, limitErrors, configErrors.length],
      });
    },
  };
}

/** Whether the record is one the edge's families take, each value in its closed set. */
function fits(answered: AnsweredRequest): boolean {
  const {
    operation,
    status,
    reason,
    seconds,
    bodyBytes,
    error,
    limitErrors,
    configErrors = [],
  } = answered;
  return (
    fitSample(edgeRequestsTotal, 'counter', { operation, status }, 1) !== undefined &&
    (reason === undefined ||
      fitSample(edgeRejectsTotal, 'counter', { operation, reason }, 1) !== undefined) &&
    (error === undefined ||
      fitSample(edgeInternalErrorsTotal, 'counter', { operation, error }, 1) !== undefined) &&
    fitSample(edgeRequestSeconds, 'summary', { operation }, seconds) !== undefined &&
    fitSample(edgeBodyBytesTotal, 'counter', { operation }, bodyBytes) !== undefined &&
    (limitErrors === undefined ||
      fitSample(edgeLimitErrorsTotal, 'counter', { operation }, limitErrors) !== undefined) &&
    configErrors.every(
      (setting) => fitSample(edgeConfigErrorsTotal, 'counter', { setting }, 1) !== undefined,
    )
  );
}
