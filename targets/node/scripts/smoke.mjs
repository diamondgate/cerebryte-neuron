// Runs the bundle, dist/neuron.mjs, as it ships: as its own process, from an environment of its
// settings alone. It must say where it listens, answer an unknown path 404 and a relay route as the
// edge does, serve the committed OpenAPI document, serve the status on its operator listener, stop
// on SIGTERM with exit 0, and refuse an invalid setting with exit 1 by its name. Each request has
// REQUEST_TIMEOUT_MS to be answered, so a hang fails at once. Usage, after scripts/bundle.mjs:
//   node scripts/smoke.mjs
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const BUNDLE = fileURLToPath(new URL('../dist/neuron.mjs', import.meta.url));
const OPENAPI = new URL('../../../openapi/neuron.openapi.json', import.meta.url);
const REQUEST_TIMEOUT_MS = 5_000;
const FLEET = '00000000-0000-4000-8000-000000000000';
const SETTINGS = {
  NEURON_FLEETS: JSON.stringify({ fleets: [{ id: FLEET }] }),
  NEURON_LISTEN: '127.0.0.1:0',
  NEURON_OPERATOR_LISTEN: '127.0.0.1:0',
  NEURON_TRUSTED_PROXIES: '127.0.0.1, ::1',
};

/** The bundle, run with `env` as its whole environment. */
function run(env) {
  const child = spawn(process.execPath, [BUNDLE], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = { stdout: '', stderr: '' };
  child.stdout.on('data', (chunk) => (out.stdout += chunk));
  child.stderr.on('data', (chunk) => (out.stderr += chunk));
  const exited = new Promise((resolve) =>
    child.on('exit', (code, signal) => resolve(code ?? signal)),
  );
  return { child, out, exited };
}

/** A GET of `path` from the listener on `port` of 127.0.0.1: its status, headers and body. */
function request(port, path) {
  return new Promise((resolve, reject) => {
    const outgoing = httpGet({ host: '127.0.0.1', port, path, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      res.on('error', reject);
    });
    outgoing.on('error', reject);
  });
}

/** A failed check, with what the bundle wrote. */
function failure(message, out) {
  return new Error(`${message}\n--- stdout\n${out.stdout}--- stderr\n${out.stderr}`);
}

/** Fails the check. */
function fail(message, out) {
  throw failure(message, out);
}

/** Resolves to `promise`, or fails once `ms` have passed. */
async function within(ms, promise, what, out) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(failure(`${what} took over ${ms} ms`, out)), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

async function served() {
  const binary = run(SETTINGS);
  const { out } = binary;
  try {
    const listening =
      /^neuron_listening public 127\.0\.0\.1:(\d+)\nneuron_listening operator 127\.0\.0\.1:(\d+)\n$/m;
    let ports;
    for (let tries = 0; tries < 1000 && ports === undefined; tries++) {
      if (binary.child.exitCode !== null) fail('the bundle exited as it started', out);
      ports = listening.exec(out.stdout)?.slice(1).map(Number);
      if (ports === undefined) await sleep(10);
    }
    if (ports === undefined) fail('the bundle never said where it listens', out);
    if (!out.stdout.startsWith('neuron_fleets 1\n')) fail('the bundle logged no fleet count', out);
    const [port, operatorPort] = ports;
    const get = (on, path) =>
      within(REQUEST_TIMEOUT_MS, request(on, path), `the answer to GET ${path}`, out);

    const unknown = await get(port, '/no-such-path');
    if (unknown.status !== 404) fail(`an unknown path answered ${unknown.status}, not 404`, out);
    const health = await get(port, '/health');
    const healthBody = JSON.parse(health.body);
    if (health.status !== 200 || healthBody.status !== 'ok') fail('/health is not ok', out);
    const relay = await get(port, `/v1/fleets/${FLEET}/sessions/responder`);
    const relayBody = JSON.parse(relay.body);
    if (
      relay.status !== 503 ||
      relayBody.reason !== 'fleet_link_down' ||
      relay.headers['retry-after'] !== '5'
    ) {
      fail(`the relay route answered ${relay.status}, not 503 fleet_link_down`, out);
    }
    const openapi = await get(port, '/openapi.json');
    const committed = JSON.parse(readFileSync(OPENAPI, 'utf8'));
    if (openapi.status !== 200 || !isDeepStrictEqual(JSON.parse(openapi.body), committed)) {
      fail('/openapi.json is not openapi/neuron.openapi.json', out);
    }
    const hidden = await get(port, '/status');
    if (hidden.status !== 404) fail('the public listener served the operator status', out);

    const status = await get(operatorPort, '/status');
    const statusBody = JSON.parse(status.body);
    if (status.status !== 200 || statusBody.fleets?.[0]?.id !== FLEET) {
      fail('the operator listener did not serve the status', out);
    }
    const { body: metrics } = await get(operatorPort, '/metrics');
    if (!metrics.includes('neuron_edge_requests_total{operation="health",status="200"} 1\n')) {
      fail('the operator listener did not count the requests', out);
    }

    binary.child.kill('SIGTERM');
    const code = await within(10_000, binary.exited, 'stopping on SIGTERM', out);
    if (code !== 0) fail(`the bundle exited ${code} on SIGTERM, not 0`, out);
    if (!out.stdout.endsWith('neuron_stopping SIGTERM\n'))
      fail('the bundle did not log its stop', out);
    if (out.stderr !== '') fail('the bundle wrote to stderr', out);
  } finally {
    if (binary.child.exitCode === null) binary.child.kill('SIGKILL');
  }
}

async function refused() {
  const binary = run({ ...SETTINGS, NEURON_FLEETS: '{' });
  const code = await within(10_000, binary.exited, 'refusing an invalid setting', binary.out);
  const expected = 'neuron_config_error NEURON_FLEETS: fleet configuration is not JSON\n';
  if (code !== 1 || binary.out.stderr !== expected || binary.out.stdout !== '') {
    fail('the bundle did not refuse an invalid NEURON_FLEETS by name, exiting 1', binary.out);
  }
}

await served();
await refused();
process.stdout.write(
  'smoke: dist/neuron.mjs serves, its OpenAPI document included, stops on SIGTERM and refuses a bad setting\n',
);
