import { describe, expect, it } from 'vitest';
import vector from '../../../../spec/engine/signed-object.json' with { type: 'json' };
import { CompositeSignatureError } from '../crypto/composite.js';
import {
  type CompositeKey,
  type HeaderFields,
  type Reference,
  alice,
  bytes,
  compositeKey,
  concat,
  FLEET,
  headerFields,
  hex,
  IDENTITY,
  INT64_MAX,
  INT64_MIN,
  ManualClock,
  MemoryReplayStore,
  NOW,
  PRESENCE,
  signedObject,
  uuid,
} from './signed-object.fixtures.js';
import {
  type SignedObjectRejectionReason,
  contentHash,
  SignedObjectRejection,
  signedObjectRejectionReasons,
} from './signed-object.js';
import {
  type SignerDirectoryInit,
  type VerifierPolicy,
  SignedObjectVerifier,
  SignerDirectory,
} from './signed-object-verifier.js';

async function outcome(
  promise: Promise<unknown>,
): Promise<SignedObjectRejectionReason | 'accepted'> {
  try {
    await promise;
    return 'accepted';
  } catch (error) {
    if (error instanceof SignedObjectRejection) return error.reason;
    throw error;
  }
}

// As the engine's SignedObjectVectorTests: one directory and policy, a fresh replay store and
// verifier per case, steps in order.
describe('signed-object vectors', () => {
  const objects: Record<string, string> = vector.objects;
  const settings = vector.verifier;
  const directory = new SignerDirectory({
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
  });
  const policy: VerifierPolicy = {
    fleetId: uuid(settings.fleet_id),
    audiences: settings.audiences,
    minimumSuite: settings.minimum_suite,
    defaultMaximumLifetime: BigInt(settings.maximum_lifetime),
  };
  const options = {
    expectedObjectType: settings.expected_object_type,
    signers: directory,
    highestEpochSeen: BigInt(settings.highest_epoch_seen),
  };

  it.each(vector.cases.map((c) => [c.name, c] as const))('%s', async (_, vectorCase) => {
    const verifier = new SignedObjectVerifier(
      policy,
      new ManualClock(settings.now),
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

  // As the engine's coverage test. Unreachable through vectors: a suite floor above the only suite,
  // a failing replay store, and committing through another verifier.
  it('exercise every rejection reachable through an object', () => {
    const expected = new Set(vector.cases.flatMap((c) => c.steps.map((step) => step.expect)));
    const unreachable = [
      'suite_below_floor',
      'replay_store_unavailable',
      'checked_by_another_verifier',
    ];
    const missing = signedObjectRejectionReasons.filter(
      (reason) => !unreachable.includes(reason) && !expected.has(reason),
    );
    expect(missing).toStrictEqual([]);
  });
});

// Objects signed here with throwaway keys, for what the vectors do not cover.
const keys = (async () => ({
  alice: await compositeKey(),
  alicePresence: await compositeKey(),
  bob: await compositeKey(),
  development: await compositeKey(),
}))();
const bob: Reference = { kind: 'roster-key', id: 'bob' };
const development: Reference = { kind: 'development-key' };

async function directoryInit(
  overrides: Partial<SignerDirectoryInit> = {},
): Promise<SignerDirectoryInit> {
  const k = await keys;
  return {
    rosterVersion: 1n,
    signers: [
      [
        'alice',
        {
          identityPublicKey: k.alice.publicKey,
          presencePublicKey: k.alicePresence.publicKey,
          active: true,
        },
      ],
      ['bob', { identityPublicKey: k.bob.publicKey, active: true, expiresAt: NOW }],
    ],
    ...overrides,
  };
}

const policy: VerifierPolicy = { fleetId: FLEET, audiences: ['worker-1'], minimumSuite: 1 };

async function setup(
  options: {
    policy?: Partial<VerifierPolicy>;
    directory?: Partial<SignerDirectoryInit>;
    store?: MemoryReplayStore;
    clock?: ManualClock;
    highestEpochSeen?: bigint;
  } = {},
) {
  const clock = options.clock ?? new ManualClock(NOW);
  const store = options.store ?? new MemoryReplayStore();
  const verifier = new SignedObjectVerifier({ ...policy, ...options.policy }, clock, store);
  const checkOptions = {
    expectedObjectType: 'job-spec',
    signers: new SignerDirectory(await directoryInit(options.directory)),
    highestEpochSeen: options.highestEpochSeen ?? 1n,
  };
  return {
    clock,
    store,
    verifier,
    checkOptions,
    verify: (encoded: Uint8Array) => verifier.verify(encoded, checkOptions),
    check: (encoded: Uint8Array) => verifier.check(encoded, checkOptions),
  };
}

async function sign(overrides: Partial<HeaderFields> = {}, signers?: CompositeKey[]) {
  const k = await keys;
  return signedObject(headerFields(overrides), signers ?? [k.alice]);
}

describe('SignedObjectVerifier', () => {
  it('accepts an object signed here and records it through expiry + 120', async () => {
    const { verify, store } = await setup();
    const verified = await verify(await sign({ expiresAt: NOW + 60n }));
    expect(verified.signedBy).toStrictEqual([{ signer: alice, role: 'identity' }]);
    expect(verified.acceptedUnderDevelopmentKey).toBe(false);
    expect([...store.entries.values()]).toStrictEqual([NOW + 180n]);
  });

  it('accepts the development key only from a directory that resolves it, and marks it', async () => {
    const k = await keys;
    const object = await sign({ signerList: [{ signer: development, role: IDENTITY }] }, [
      k.development,
    ]);
    expect(await outcome((await setup()).verify(object))).toBe('development_signer_not_accepted');
    const { verify } = await setup({
      directory: { developmentKey: { identityPublicKey: k.development.publicKey, active: true } },
    });
    expect((await verify(object)).acceptedUnderDevelopmentKey).toBe(true);
  });

  it('marks every object verified against a development roster', async () => {
    const { verify } = await setup({ directory: { acceptedUnderDevelopmentKey: true } });
    expect((await verify(await sign())).acceptedUnderDevelopmentKey).toBe(true);
  });

  it('refuses a suite below the floor', async () => {
    const { verify } = await setup({ policy: { minimumSuite: 2 } });
    expect(await outcome(verify(await sign()))).toBe('suite_below_floor');
  });

  it('applies a per-type maximum lifetime, inclusively, and the default to other types', async () => {
    const { verify } = await setup({ policy: { maximumLifetimes: [['job-spec', 3600n]] } });
    expect(await outcome(verify(await sign({ expiresAt: NOW + 3600n })))).toBe('accepted');
    expect(await outcome(verify(await sign({ expiresAt: NOW + 3601n })))).toBe('lifetime_too_long');
    const other = await setup({ policy: { maximumLifetimes: [['lease-request', 60n]] } });
    expect(await outcome(other.verify(await sign({ expiresAt: NOW + 86_400n })))).toBe('accepted');
  });

  it('refuses a presence signature made with the identity key', async () => {
    const k = await keys;
    const signerList = [
      { signer: alice, role: IDENTITY },
      { signer: alice, role: PRESENCE },
    ];
    const { verify } = await setup();
    expect(await outcome(verify(await sign({ signerList }, [k.alice, k.alicePresence])))).toBe(
      'accepted',
    );
    expect(await outcome(verify(await sign({ signerList }, [k.alice, k.alice])))).toBe(
      'invalid_signature',
    );
  });

  it('reports a missing key for a role as roster_stale only when the header names a newer roster', async () => {
    const k = await keys;
    const signerList = [
      { signer: bob, role: IDENTITY },
      { signer: bob, role: PRESENCE },
    ];
    const { verify } = await setup();
    expect(await outcome(verify(await sign({ signerList }, [k.bob, k.bob])))).toBe(
      'unknown_signer',
    );
    expect(
      await outcome(verify(await sign({ signerList, rosterVersion: 2n }, [k.bob, k.bob]))),
    ).toBe('roster_stale');
  });

  it('refuses reserved and development references as such, even under a newer roster', async () => {
    const k = await keys;
    const certificate: Reference = {
      kind: 'session-certificate',
      certificateHash: new Uint8Array(32),
    };
    const { verify } = await setup();
    for (const [signer, reason] of [
      [certificate, 'unsupported_signer_reference'],
      [development, 'development_signer_not_accepted'],
    ] as const) {
      const object = await sign({ signerList: [{ signer, role: IDENTITY }], rosterVersion: 2n }, [
        k.alice,
      ]);
      expect(await outcome(verify(object))).toBe(reason);
    }
  });

  it('records nothing for a roster_stale object, so the newer roster accepts it', async () => {
    const object = await sign({ rosterVersion: 2n });
    const { verifier, store, checkOptions } = await setup();
    expect(await outcome(verifier.verify(object, checkOptions))).toBe('roster_stale');
    const newer = new SignerDirectory(await directoryInit({ rosterVersion: 2n }));
    expect(await outcome(verifier.verify(object, { ...checkOptions, signers: newer }))).toBe(
      'accepted',
    );
    expect(store.entries.size).toBe(1);
  });

  it('judges a signer valid through its expiry second', async () => {
    const k = await keys;
    const object = await sign({ signerList: [{ signer: bob, role: IDENTITY }] }, [k.bob]);
    expect(await outcome((await setup()).verify(object))).toBe('accepted');
    const later = await setup({ clock: new ManualClock(NOW + 1n) });
    expect(await outcome(later.verify(object))).toBe('signer_expired');
  });
});

describe('SignedObjectVerifier time arithmetic', () => {
  it('floors the clock to whole seconds, downwards before 1970', async () => {
    const expiresAt = NOW + 60n;
    const object = await sign({ expiresAt });
    const clock = new ManualClock(0);
    const { verify } = await setup({ clock });
    clock.milliseconds = Number(expiresAt + 121n) * 1000 - 1;
    expect(await outcome(verify(object))).toBe('accepted');
    clock.milliseconds = -1;
    const early = await sign({ issuedAt: 120n, expiresAt: 3600n });
    expect(await outcome(verify(early))).toBe('not_yet_valid');
    clock.milliseconds = 0;
    expect(await outcome(verify(early))).toBe('accepted');
  });

  it('reads a NaN clock as the earliest time', async () => {
    const clock = new ManualClock(0);
    clock.milliseconds = NaN;
    expect(await outcome((await setup({ clock })).verify(await sign()))).toBe('not_yet_valid');
  });

  it('refuses a lifetime that overflows i64', async () => {
    const object = await sign({ issuedAt: INT64_MIN, expiresAt: INT64_MAX });
    expect(await outcome((await setup()).verify(object))).toBe('lifetime_too_long');
    // As the engine, whose Int64 subtraction overflows, even under a maximum beyond i64.
    const unbounded = await setup({ policy: { defaultMaximumLifetime: 2n ** 64n } });
    expect(await outcome(unbounded.verify(object))).toBe('lifetime_too_long');
  });

  it('saturates at the top of i64 instead of overflowing expiry + 120 and now + 120', async () => {
    const object = await sign({ issuedAt: INT64_MAX - 1n, expiresAt: INT64_MAX });
    expect(await outcome((await setup()).verify(object))).toBe('not_yet_valid');
    const clock = new ManualClock(0);
    clock.milliseconds = Infinity;
    const { verify, store } = await setup({ clock });
    expect(await outcome(verify(object))).toBe('accepted');
    expect([...store.entries.values()]).toStrictEqual([INT64_MAX]);
  });

  it('compares exactly at the bottom of i64, where issuedAt - 120 would overflow', async () => {
    const object = await sign({ issuedAt: INT64_MIN, expiresAt: INT64_MIN + 1n });
    expect(await outcome((await setup()).verify(object))).toBe('expired');
    const clock = new ManualClock(0);
    clock.milliseconds = -Infinity;
    expect(await outcome((await setup({ clock })).verify(object))).toBe('accepted');
  });
});

describe('SignedObjectVerifier and the replay store', () => {
  const failing = (
    method: 'contains' | 'insert',
    failure: () => Promise<boolean>,
  ): MemoryReplayStore => {
    const store = new MemoryReplayStore();
    return Object.assign(store, { [method]: failure });
  };

  it.each([
    [
      'throws',
      () => {
        throw new Error('store down');
      },
    ],
    ['rejects', () => Promise.reject(new Error('store down'))],
    ['answers something other than a boolean', () => Promise.resolve('no' as unknown as boolean)],
  ])('refuses as replay_store_unavailable when contains %s', async (_, failure) => {
    const { verify } = await setup({ store: failing('contains', failure) });
    expect(await outcome(verify(await sign()))).toBe('replay_store_unavailable');
  });

  it('refuses as replay_store_unavailable when insert fails, and records nothing', async () => {
    const store = new MemoryReplayStore();
    const insert = store.insert.bind(store);
    store.insert = () => Promise.reject(new Error('store down'));
    const { verify } = await setup({ store });
    const object = await sign();
    expect(await outcome(verify(object))).toBe('replay_store_unavailable');
    expect(store.entries.size).toBe(0);
    store.insert = insert;
    expect(await outcome(verify(object))).toBe('accepted');
  });

  it('refuses an object that expired between check and commit, at expiry + 121', async () => {
    const expiresAt = NOW + 60n;
    const object = await sign({ expiresAt });
    const { check, verifier, clock, store } = await setup();
    const checked = await check(object);
    clock.milliseconds = Number(expiresAt + 121n) * 1000;
    expect(await outcome(verifier.commit(checked))).toBe('expired');
    expect(store.entries.size).toBe(0);
    clock.milliseconds = Number(expiresAt + 120n) * 1000;
    expect(await outcome(verifier.commit(checked))).toBe('accepted');
  });

  it('refuses an object whose signer expired between check and commit', async () => {
    const k = await keys;
    const object = await sign({ signerList: [{ signer: bob, role: IDENTITY }] }, [k.bob]);
    const { check, verifier, clock } = await setup();
    const checked = await check(object);
    clock.milliseconds = Number(NOW + 1n) * 1000;
    expect(await outcome(verifier.commit(checked))).toBe('signer_expired');
  });

  it('commits only through the verifier that checked, and never a copy', async () => {
    const object = await sign();
    const store = new MemoryReplayStore();
    const first = await setup({ store });
    const second = await setup({ store });
    const checked = await first.check(object);
    expect(await outcome(second.verifier.commit(checked))).toBe('checked_by_another_verifier');
    expect(await outcome(first.verifier.commit({ ...checked }))).toBe(
      'checked_by_another_verifier',
    );
    expect(store.entries.size).toBe(0);
    expect(await outcome(first.verifier.commit(checked))).toBe('accepted');
    expect(await outcome(first.verifier.commit(checked))).toBe('replayed');
  });

  it('accepts only one of two concurrent copies', async () => {
    const object = await sign();
    const { check, verifier } = await setup();
    const [a, b] = await Promise.all([check(object), check(object)]);
    const results = await Promise.all([outcome(verifier.commit(a)), outcome(verifier.commit(b))]);
    expect(results.sort()).toStrictEqual(['accepted', 'replayed']);
  });
});

describe('SignedObjectVerifier with inputs the caller changes', () => {
  it('verifies the bytes it was given, whatever happens to the buffer after the call', async () => {
    const object = await sign();
    const { verify } = await setup();
    const buffer = new Uint8Array(object);
    const result = verify(buffer);
    buffer.fill(0);
    expect(await outcome(result)).toBe('accepted');
  });

  it('copies a Node Buffer, which is a Uint8Array', async () => {
    const NodeBuffer = (globalThis as { Buffer?: { from(data: Uint8Array): Uint8Array } }).Buffer;
    if (!NodeBuffer) throw new Error('core tests run on Node, which has Buffer');
    const buffer = NodeBuffer.from(await sign());
    const { verify } = await setup();
    const result = verify(buffer);
    buffer.fill(0);
    expect(await outcome(result)).toBe('accepted');
  });

  // new Uint8Array(arrayBuffer) wraps rather than copies, so the caller could change the body
  // between check and commit and have unchecked bytes committed.
  it('refuses anything but a Uint8Array, such as an ArrayBuffer it could only wrap', async () => {
    const object = await sign();
    const { check, verify } = await setup();
    const others = [
      new Uint8Array(object).buffer,
      new DataView(new Uint8Array(object).buffer),
      new Uint16Array(object),
      Array.from(object),
    ];
    for (const other of others) {
      await expect(check(other as unknown as Uint8Array)).rejects.toThrow(TypeError);
      await expect(verify(other as unknown as Uint8Array)).rejects.toThrow(TypeError);
    }
  });

  it('commits what it checked, not what the caller changed in the checked object', async () => {
    const object = await sign();
    const { check, verifier } = await setup();
    const checked = await check(object);
    checked.object.body.fill(0);
    checked.object.header.uniqueId.fill(0);
    const verified = await verifier.commit(checked);
    expect(verified.object.body).toStrictEqual(new TextEncoder().encode('{"job":"build"}'));
    expect(verified.object.header.uniqueId).not.toStrictEqual(new Uint8Array(16));
  });

  it('copies its policy and directory on construction', async () => {
    const k = await keys;
    const fleetId = new Uint8Array(FLEET);
    const audiences = new Set(['worker-1']);
    const identityPublicKey = new Uint8Array(k.alice.publicKey);
    const signers = new SignerDirectory({
      rosterVersion: 1n,
      signers: [['alice', { identityPublicKey, active: true }]],
    });
    const verifier = new SignedObjectVerifier(
      { fleetId, audiences, minimumSuite: 1 },
      new ManualClock(NOW),
      new MemoryReplayStore(),
    );
    fleetId.fill(0);
    audiences.clear();
    identityPublicKey.fill(0);
    const result = verifier.verify(await sign(), {
      expectedObjectType: 'job-spec',
      signers,
      highestEpochSeen: 1n,
    });
    expect(await outcome(result)).toBe('accepted');
  });
});

describe('SignedObjectVerifier setup', () => {
  it('refuses a fleet id that is not 16 bytes, or not a Uint8Array', () => {
    const withFleet = (fleetId: unknown) => () =>
      new SignedObjectVerifier(
        { ...policy, fleetId: fleetId as Uint8Array },
        new ManualClock(NOW),
        new MemoryReplayStore(),
      );
    expect(withFleet(new Uint8Array(15))).toThrow(RangeError);
    expect(withFleet(new Uint8Array(FLEET).buffer)).toThrow(TypeError);
    expect(withFleet(Array.from(FLEET))).toThrow(TypeError);
  });

  it('takes audiences as a list or a set of tokens, never as a string', async () => {
    const withAudiences = (audiences: unknown) => () =>
      new SignedObjectVerifier(
        { ...policy, audiences: audiences as string[] },
        new ManualClock(NOW),
        new MemoryReplayStore(),
      );
    expect(withAudiences('worker-1')).toThrow(TypeError);
    expect(withAudiences([1])).toThrow(TypeError);
    expect(withAudiences(undefined)).toThrow(TypeError);
    for (const audience of ['', 'worker 1', '\u00e9', 'a'.repeat(256)]) {
      expect(withAudiences([audience])).toThrow(RangeError);
    }
    const { verify } = await setup({ policy: { audiences: new Set(['worker-1', 'worker-2']) } });
    expect(await outcome(verify(await sign({ audience: 'worker-2' })))).toBe('accepted');
    expect(await outcome(verify(await sign({ audience: 'w' })))).toBe('wrong_audience');
  });

  it('refuses a directory holding a key twice, an id twice, or an id that is not a token', async () => {
    const k = await keys;
    const entry = { identityPublicKey: k.alice.publicKey, active: true };
    const cases: SignerDirectoryInit[] = [
      {
        rosterVersion: 1n,
        signers: [['alice', { ...entry, presencePublicKey: k.alice.publicKey }]],
      },
      {
        rosterVersion: 1n,
        signers: [
          ['alice', entry],
          ['bob', entry],
        ],
      },
      { rosterVersion: 1n, signers: [['alice', entry]], developmentKey: entry },
      {
        rosterVersion: 1n,
        signers: [
          ['alice', entry],
          ['alice', { identityPublicKey: k.bob.publicKey, active: true }],
        ],
      },
      { rosterVersion: 1n, signers: [['al ice', entry]] },
      { rosterVersion: 1n, signers: [['\u00e9', entry]] },
      { rosterVersion: 1n, signers: [['a'.repeat(256), entry]] },
      { rosterVersion: -1n, signers: [] },
      { rosterVersion: 2n ** 64n, signers: [] },
      { rosterVersion: 1n, signers: [['alice', { ...entry, expiresAt: INT64_MAX + 1n }]] },
    ];
    for (const init of cases) expect(() => new SignerDirectory(init)).toThrow();
  });

  it('refuses a directory key not shaped as a composite public key, at construction', async () => {
    const k = await keys;
    const key = k.alice.publicKey;
    const withKey = (identityPublicKey: unknown) => () =>
      new SignerDirectory({
        rosterVersion: 1n,
        signers: [['alice', { identityPublicKey: identityPublicKey as Uint8Array, active: true }]],
      });
    const compressed = new Uint8Array(key);
    compressed[1952] = 0x02;
    for (const bad of [key.subarray(1), concat(key, [0]), new Uint8Array(0), compressed]) {
      expect(withKey(bad)).toThrow(RangeError);
    }
    expect(withKey(new Uint8Array(key).buffer)).toThrow(TypeError);
    expect(withKey(key)).not.toThrow();
  });

  it('refuses, by throwing and recording nothing, a well-shaped key that does not import', async () => {
    const k = await keys;
    const offCurve = new Uint8Array(k.alice.publicKey);
    offCurve[offCurve.length - 1] = (offCurve[offCurve.length - 1] ?? 0) ^ 0x01;
    const { verify, store } = await setup({
      directory: { signers: [['alice', { identityPublicKey: offCurve, active: true }]] },
    });
    const error = await verify(await sign()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CompositeSignatureError);
    expect((error as CompositeSignatureError).reason).toBe('malformed_public_key');
    expect(store.entries.size).toBe(0);
  });
});

// Numeric inputs are bigints, or a u16 for the suite floor; anything else would apply no limit, so
// it throws rather than refusing or accepting the object.
describe('SignedObjectVerifier with numeric inputs out of type or range', () => {
  it.each([undefined, NaN, 5, '5', -1n, 2n ** 64n])(
    'throws for a highest epoch seen of %s',
    async (value) => {
      const { verifier, checkOptions } = await setup();
      const result = verifier.check(await sign(), {
        ...checkOptions,
        highestEpochSeen: value as bigint,
      });
      await expect(result).rejects.toThrow(typeof value === 'bigint' ? RangeError : TypeError);
    },
  );

  it('throws for signers that are not a SignerDirectory', async () => {
    const { verifier, checkOptions } = await setup();
    const k = await keys;
    const lookalike = {
      rosterVersion: 2n,
      acceptedUnderDevelopmentKey: false,
      entry: () => ({ identityPublicKey: k.alice.publicKey, active: true }),
    } as unknown as SignerDirectory;
    const result = verifier.check(await sign(), { ...checkOptions, signers: lookalike });
    await expect(result).rejects.toThrow(TypeError);
  });

  it.each([NaN, 1, undefined, -1n, 2n ** 64n])(
    'refuses a directory roster version of %s',
    async (rosterVersion) => {
      const init = await directoryInit({ rosterVersion: rosterVersion as bigint });
      const error = typeof rosterVersion === 'bigint' ? RangeError : TypeError;
      expect(() => new SignerDirectory(init)).toThrow(error);
    },
  );

  it.each([Number(NOW) - 1, NaN, INT64_MIN - 1n, INT64_MAX + 1n])(
    'refuses a signer expiry of %s',
    async (expiresAt) => {
      const k = await keys;
      const init = await directoryInit({
        signers: [
          [
            'alice',
            { identityPublicKey: k.alice.publicKey, active: true, expiresAt: expiresAt as bigint },
          ],
        ],
      });
      const error = typeof expiresAt === 'bigint' ? RangeError : TypeError;
      expect(() => new SignerDirectory(init)).toThrow(error);
    },
  );

  const construct = (overrides: Record<string, unknown>) => () =>
    new SignedObjectVerifier(
      { ...policy, ...overrides } as VerifierPolicy,
      new ManualClock(NOW),
      new MemoryReplayStore(),
    );

  it.each([NaN, 1.5, -1, 65536, '1', 1n, undefined])(
    'refuses a minimum suite of %s',
    (minimumSuite) => {
      expect(construct({ minimumSuite })).toThrow(
        typeof minimumSuite === 'number' ? RangeError : TypeError,
      );
    },
  );

  it.each([NaN, 60, '60', -1n])('refuses a default maximum lifetime of %s', (seconds) => {
    const error = typeof seconds === 'bigint' ? RangeError : TypeError;
    expect(construct({ defaultMaximumLifetime: seconds })).toThrow(error);
  });

  it.each([
    ['a NaN lifetime', [['job-spec', NaN]], TypeError],
    ['a number lifetime', [['job-spec', 60]], TypeError],
    ['a negative lifetime', [['job-spec', -1n]], RangeError],
    ['an object type that is not a string', [[1, 60n]], TypeError],
  ])('refuses maximum lifetimes with %s', (_, maximumLifetimes, error) => {
    expect(construct({ maximumLifetimes })).toThrow(error);
  });

  it('accepts a lifetime of zero, which refuses every object as too long', async () => {
    const { verify } = await setup({ policy: { defaultMaximumLifetime: 0n } });
    expect(await outcome(verify(await sign()))).toBe('lifetime_too_long');
  });
});
