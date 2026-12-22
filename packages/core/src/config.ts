// The deployment's configuration: the static allowlist of fleets a Neuron serves (cerebryte-neuron#1,
// "Single-fleet or multi-fleet"). Only the operator lists a fleet, out of band; fleets never
// register themselves. Every value is public: nothing here is a secret.
import { z } from 'zod';

/** The most fleets one Neuron serves. */
export const MAXIMUM_FLEETS = 64;

/**
 * A fleet id's one spelling: its UUID as 8-4-4-4-12 lowercase hex digits. Any other spelling is
 * refused, not normalised, in the configuration and in request paths alike.
 */
export const FLEET_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface FleetConfig {
  readonly id: string;
}

export interface NeuronConfig {
  /** The fleets served, by fleet id. */
  readonly fleets: ReadonlyMap<string, FleetConfig>;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

// Strict objects: a field this version does not know is refused, never ignored.
const schema = z.strictObject({
  fleets: z.array(z.strictObject({ id: z.string().regex(FLEET_ID_PATTERN) })).max(MAXIMUM_FLEETS),
});

/**
 * Parses `{"fleets":[{"id":"<fleet id>"}]}`: at most MAXIMUM_FLEETS fleets, each listed once.
 * Throws ConfigError, naming where the text is wrong but never quoting it, so a deployment with
 * an invalid allowlist does not start.
 */
export function parseConfig(text: string): NeuronConfig {
  if (typeof text !== 'string') throw new ConfigError('fleet configuration is not text');
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ConfigError('fleet configuration is not JSON');
  }
  const result = schema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue?.path.length ? issue.path.join('.') : 'the configuration';
    throw new ConfigError(
      `fleet configuration: ${where} is not valid (${issue?.code ?? 'invalid'})`,
    );
  }
  const fleets = new Map<string, FleetConfig>();
  for (const [index, { id }] of result.data.fleets.entries()) {
    if (fleets.has(id)) {
      throw new ConfigError(`fleet configuration: fleets.${index}.id is listed twice`);
    }
    fleets.set(id, Object.freeze({ id }));
  }
  return Object.freeze({ fleets });
}
