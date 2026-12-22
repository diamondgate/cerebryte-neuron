// The signed-object vector cases from packages/core, run inside workerd with
// webcrypto_modern_algorithms: a fresh replay store and verifier per case, steps in order.
import {
  type ReplayStore,
  contentHash,
  SignedObjectRejection,
  SignedObjectVerifier,
  SignerDirectory,
} from '@cerebryte-neuron/core';
import { describe, expect, it } from 'vitest';
import vector from '../../../spec/engine/signed-object.json' with { type: 'json' };

const bytes = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
const hex = (data: Uint8Array) =>
  Array.from(data, (byte) => byte.toString(16).padStart(2, '0')).join('');
const uuid = (text: string) =>
  Uint8Array.from(text.replaceAll('-', '').match(/../g) ?? [], (pair) => parseInt(pair, 16));

/** The engine's InMemoryReplayStore: held through retainUntil; pruned 120 s after it lapses. */
class MemoryReplayStore implements ReplayStore {
  readonly #entries = new Map<string, bigint>();

  async contains(key: string, now: bigint): Promise<boolean> {
    const held = this.#entries.get(key);
    return held !== undefined && now <= held;
  }

  async insert(key: string, retainUntil: bigint, now: bigint): Promise<boolean> {
    for (const [entry, held] of this.#entries) {
      if (held < now - 120n) this.#entries.delete(entry);
    }
    const held = this.#entries.get(key);
    if (held !== undefined && now <= held) return false;
    this.#entries.set(key, retainUntil);
    return true;
  }
}

describe('signed-object vectors in workerd', () => {
  const objects: Record<string, string> = vector.objects;
  const settings = vector.verifier;
  const options = {
    expectedObjectType: settings.expected_object_type,
    signers: new SignerDirectory({
      rosterVersion: BigInt(settings.roster_version),
      signers: settings.signers.map((signer) => [
        signer.id,
        {
          identityPublicKey: bytes(signer.identity_public_key),
          ...('presence_public_key' in signer && {
            presencePublicKey: bytes(signer.presence_public_key),
          }),
          active: signer.status === 'active',
          ...('expires' in signer && { expiresAt: BigInt(signer.expires) }),
        },
      ]),
    }),
    highestEpochSeen: BigInt(settings.highest_epoch_seen),
  };
  const policy = {
    fleetId: uuid(settings.fleet_id),
    audiences: settings.audiences,
    minimumSuite: settings.minimum_suite,
    defaultMaximumLifetime: BigInt(settings.maximum_lifetime),
  };

  it.each(vector.cases.map((c) => [c.name, c] as const))('%s', async (_, vectorCase) => {
    const verifier = new SignedObjectVerifier(
      policy,
      { now: () => settings.now * 1000 },
      new MemoryReplayStore(),
    );
    for (const step of vectorCase.steps) {
      const encoded = objects[step.object];
      if (encoded === undefined) throw new Error(`no object named ${step.object}`);
      let result: string = 'accepted';
      let hash: string | undefined;
      try {
        hash = hex(await contentHash((await verifier.verify(bytes(encoded), options)).object));
      } catch (error) {
        if (!(error instanceof SignedObjectRejection)) throw error;
        result = error.reason;
      }
      expect({ result, hash }).toStrictEqual({ result: step.expect, hash: step.content_hash });
    }
  });
});
