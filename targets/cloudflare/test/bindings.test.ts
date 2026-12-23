// The Worker's handler given bindings other than those it started with, as Cloudflare may give a
// running isolate after a `wrangler secret put` or a deploy that changes only vars: each change
// takes effect on the next request, the edge is built again once for it and not for bindings
// that did not change, an invalid operator token switches off the status alone, and an invalid
// fleet allowlist is never answered with the edge it replaced.
import * as core from '@cerebryte-neuron/core';
import { createExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import vector from '../../../spec/engine/session.json' with { type: 'json' };
import worker from '../src/worker.js';

vi.mock('@cerebryte-neuron/core', async (importOriginal) => {
  const original = await importOriginal<typeof core>();
  return { ...original, parseConfig: vi.fn(original.parseConfig) };
});

type Bindings = Env & { readonly NEURON_OPERATOR_TOKEN?: string };

const FLEET = vector.fleet_id.toLowerCase();
const origin = 'https://neuron.test';
/** The test-only operator token vitest.config.ts binds as the secret NEURON_OPERATOR_TOKEN. */
const OPERATOR_TOKEN = 'TEST-ONLY-FAKE-OPERATOR-TOKEN-000000000000000000';
/** Another test-only token, plainly not one any deployment holds, as a rotation would set. */
const ROTATED_TOKEN = 'TEST-ONLY-FAKE-ROTATED-OPERATOR-TOKEN-0000000000';

/**
 * A fleet allowlist as NEURON_FLEETS. `wrangler types` types the var as wrangler.jsonc's empty list;
 * a deployment's lists its own fleets.
 */
const fleets = (ids: string[]) =>
  JSON.stringify({ fleets: ids.map((id) => ({ id })) }) as Env['NEURON_FLEETS'];

/** The bindings the Worker started with, as a handler is given them. */
const started: Bindings = { ...env };
/** How many times the edge was built, or a build tried: each build parses NEURON_FLEETS first. */
const builds = () => vi.mocked(core.parseConfig).mock.calls.length;

const fetch = (bindings: Bindings, path: string, token?: string) =>
  worker.fetch(
    new Request(`${origin}${path}`, token ? { headers: { authorization: `Bearer ${token}` } } : {}),
    bindings,
    createExecutionContext(),
  );
const status = (bindings: Bindings, token: string) => fetch(bindings, '/v1/operator/status', token);
const responder = (bindings: Bindings) => fetch(bindings, `/v1/fleets/${FLEET}/sessions/responder`);

async function snapshot(res: Response) {
  const headers: [string, string][] = [];
  res.headers.forEach((value, name) => headers.push([name, value]));
  return { status: res.status, headers, body: new Uint8Array(await res.arrayBuffer()) };
}
const unknownPath = async (bindings: Bindings) => snapshot(await fetch(bindings, '/nope'));

// Taken as the file loads: vitest clears the spy's calls before each test.
const startupBuilds = builds();

// First, so that its first request is the Worker's first.
it('builds the edge once as it starts, and not again for bindings that did not change', async () => {
  expect(startupBuilds).toBe(1);
  expect((await status(started, OPERATOR_TOKEN)).status).toBe(200);
  expect((await status({ ...started }, OPERATOR_TOKEN)).status).toBe(200);
  expect((await responder(started)).status).toBe(503);
  expect(builds()).toBe(0);
});

describe('the worker given changed bindings', () => {
  beforeEach(async () => {
    expect((await status(started, OPERATOR_TOKEN)).status).toBe(200);
  });

  it('answers a rotated token, and the token it replaced as an unknown path', async () => {
    const rotated: Bindings = { ...started, NEURON_OPERATOR_TOKEN: ROTATED_TOKEN };
    const before = builds();

    expect((await status(rotated, ROTATED_TOKEN)).status).toBe(200);
    expect(await snapshot(await status(rotated, OPERATOR_TOKEN))).toStrictEqual(
      await unknownPath(rotated),
    );
    expect(builds()).toBe(before + 1);
  });

  it('answers the status as an unknown path once its token is deleted', async () => {
    const deleted: Env & { NEURON_OPERATOR_TOKEN?: string } = { ...started };
    delete deleted.NEURON_OPERATOR_TOKEN;

    expect(await snapshot(await status(deleted, OPERATOR_TOKEN))).toStrictEqual(
      await unknownPath(deleted),
    );
  });

  it('answers a fleet taken off NEURON_FLEETS as an unknown path', async () => {
    const removed: Bindings = { ...started, NEURON_FLEETS: fleets([]) };

    expect(await snapshot(await responder(removed))).toStrictEqual(await unknownPath(removed));
    const res = await status(removed, OPERATOR_TOKEN);
    expect(((await res.json()) as { fleets: unknown }).fleets).toStrictEqual([]);
    expect((await responder(started)).status).toBe(503);
  });

  it('reports a binding removed or added', async () => {
    const unbound: Bindings = { ...started, NEURON_LIMIT_ADDRESS: undefined as never };
    const limits = async (bindings: Bindings) =>
      ((await (await status(bindings, OPERATOR_TOKEN)).json()) as { limits: unknown }).limits;

    expect(await limits(unbound)).toStrictEqual({
      address: 'unbound',
      addressSignIn: 'bound',
      fleetSignIn: 'bound',
    });
    expect(await limits(started)).toStrictEqual({
      address: 'bound',
      addressSignIn: 'bound',
      fleetSignIn: 'bound',
    });
  });

  it.each([
    ['too short', 'TEST-ONLY-INVALID'],
    ['empty', ''],
    ['63 hex digits', '0123456789abcdef'.repeat(4).slice(1)],
  ])(
    'switches off only the status while the token is %s, and on again once it is valid',
    async (_, value) => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const invalid: Bindings = { ...started, NEURON_OPERATOR_TOKEN: value };
      const before = builds();

      expect((await fetch(invalid, '/health')).status).toBe(200);
      expect((await responder(invalid)).status).toBe(503);
      for (const token of [OPERATOR_TOKEN, value, undefined]) {
        const res = await fetch(invalid, '/v1/operator/status', token);
        expect(await snapshot(res)).toStrictEqual(await unknownPath(invalid));
      }
      expect(builds()).toBe(before + 1);
      expect(log.mock.calls).toStrictEqual([['neuron_config_error', 'operator_token']]);

      const rotated: Bindings = { ...started, NEURON_OPERATOR_TOKEN: ROTATED_TOKEN };
      expect((await status(rotated, ROTATED_TOKEN)).status).toBe(200);
      expect(builds()).toBe(before + 2);
      expect(log).toHaveBeenCalledTimes(1);
      log.mockRestore();
    },
  );

  it('never answers with the edge it replaced when NEURON_FLEETS is invalid', async () => {
    const value = 'TEST-ONLY-INVALID';
    for (const invalid of [
      { ...started, NEURON_FLEETS: fleets([value]) },
      { ...started, NEURON_FLEETS: 'TEST-ONLY-INVALID' as Env['NEURON_FLEETS'] },
    ] satisfies Bindings[]) {
      const before = builds();
      for (const attempt of [
        () => fetch(invalid, '/health'),
        () => status(invalid, OPERATOR_TOKEN),
        () => responder(invalid),
      ]) {
        let thrown: unknown;
        try {
          await attempt();
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(core.ConfigError);
        expect((thrown as Error).message).not.toContain(value);
      }
      expect(builds()).toBe(before + 1);
      expect((await status(started, OPERATOR_TOKEN)).status).toBe(200);
    }
  });
});
