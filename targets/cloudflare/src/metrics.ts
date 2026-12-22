// Neuron's metrics on Cloudflare: every sample is one data point of Workers Analytics Engine,
// written through the NEURON_METRICS binding (cerebryte-neuron#1, "Cloudflare only"). Analytics
// Engine keeps each data point, so its SQL API sums and counts them; the in-memory registry and its
// encoders are for the generic binary.
//
// One data point per sample, and nothing else:
//
//   index1            the family's exported name, such as `neuron_edge_requests_total`; Analytics
//                     Engine samples by it, so each family is sampled on its own
//   blob1, blob2, ... the sample's label values, in the order the catalogue declares the family's
//                     labels: edge_requests_total is operation, status; edge_rejects_total
//                     operation, reason; edge_request_seconds and edge_body_bytes_total operation
//   double1           the value: a counter's increment, or a duration's seconds
//
// A count is `SUM(_sample_interval * double1)`, and a duration's count `SUM(_sample_interval)`.
// Every label value is one of the catalogue's closed set, so no fleet id, address, path or body
// is ever written; the time of each data point is Analytics Engine's own. A sample that does not
// fit its family, or is of a family not in Neuron's catalogue, is dropped unwritten, as the
// registry drops it; Analytics Engine has no count of what was dropped.
import {
  discardMetrics,
  fitSample,
  type MetricFamily,
  type MetricKind,
  type MetricLabels,
  type MetricsSink,
  neuronCatalogue,
} from '@cerebryte-neuron/core';

const catalogue: ReadonlySet<MetricFamily> = new Set(neuronCatalogue);

/** A sink writing to `dataset`, or one that records nothing when the deployment binds none. */
export function analyticsEngineSink(dataset: AnalyticsEngineDataset | undefined): MetricsSink {
  if (!dataset) return discardMetrics;
  const write = (family: MetricFamily, kind: MetricKind, labels: MetricLabels, value: number) => {
    const blobs = catalogue.has(family) ? fitSample(family, kind, labels, value) : undefined;
    if (!blobs) return;
    dataset.writeDataPoint({ indexes: [family.exportedName], blobs: [...blobs], doubles: [value] });
  };
  return {
    increment: (family, labels, amount = 1) => write(family, 'counter', labels, amount),
    observe: (family, seconds, labels) => write(family, 'summary', labels, seconds),
  };
}
