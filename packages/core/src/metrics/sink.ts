// The port Neuron records its metrics through (cerebryte-neuron#1, "Cloudflare and generic-binary
// parity"): the generic binary keeps them in a MetricRegistry, and a target may send each sample
// elsewhere. Recording is never part of an answer: a sink that fails loses the sample, never the
// request.
import type { AnsweredRequest } from './catalogue.js';
import type { MetricFamily, MetricLabels } from './family.js';

/** Where samples go. A sample that does not fit its family is the sink's to drop. */
export interface MetricsSink {
  /** Adds `amount`, 1 unless given, to a counter. */
  increment<L extends MetricLabels>(
    family: MetricFamily<L>,
    labels: NoInfer<L>,
    amount?: number,
  ): void;
  /** Adds one duration, in seconds. */
  observe<L extends MetricLabels>(
    family: MetricFamily<L>,
    seconds: number,
    labels: NoInfer<L>,
  ): void;
  /**
   * Takes each answered request once, after its samples, for a sink that keeps one record per
   * request, as the Cloudflare Worker does to bound what it writes to Analytics Engine.
   */
  request?(answered: AnsweredRequest): void;
}

/** A sink that keeps nothing, for a deployment that records no metrics. */
export const discardMetrics: MetricsSink = {
  increment: () => undefined,
  observe: () => undefined,
};

/**
 * `sink`, made unable to fail its caller: a sample whose recording throws is dropped. The first
 * such failure is logged by the error's name alone, since its message could carry what was
 * recorded; later ones are not, so a broken sink cannot flood the logs.
 */
export function guardedSink(sink: MetricsSink): MetricsSink {
  let logged = false;
  const guard = (record: () => void) => {
    try {
      record();
    } catch (error) {
      if (logged) return;
      logged = true;
      console.error(
        'neuron_metrics_sink_error',
        error instanceof Error ? error.name : typeof error,
      );
    }
  };
  return {
    increment: (family, labels, amount) => guard(() => sink.increment(family, labels, amount)),
    observe: (family, seconds, labels) => guard(() => sink.observe(family, seconds, labels)),
    request: (answered) => guard(() => sink.request?.(answered)),
  };
}
