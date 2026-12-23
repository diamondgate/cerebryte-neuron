// The binary as it ships, dist/main.js (built by test/build.ts), run as its own process with an
// environment of its settings alone: what it logs as it starts, its two listeners, how it stops on
// SIGTERM and SIGINT, and on a second signal, and how it refuses a setting that is invalid.
import { type ChildProcess, spawn } from 'node:child_process';
import { connect, createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { send } from './client.js';

const MAIN = fileURLToPath(new URL('../dist/main.js', import.meta.url));
const FLEET = '6f1d3c1e-9a4b-4c55-8e2a-3b7d9f0a1c24';
/** A marker no line the binary writes may quote. */
const MARKER = 'MARKER7f3a';
const SETTINGS = {
  NEURON_FLEETS: JSON.stringify({ fleets: [{ id: FLEET }] }),
  NEURON_LISTEN: '127.0.0.1:0',
  NEURON_OPERATOR_LISTEN: '127.0.0.1:0',
  NEURON_TRUSTED_PROXIES: '127.0.0.1',
};

interface Run {
  readonly child: ChildProcess;
  readonly stdout: () => string;
  readonly stderr: () => string;
  /** Its exit code, or the signal that ended it. */
  readonly exited: Promise<number | NodeJS.Signals | null>;
}

const runs: Run[] = [];
afterEach(() => {
  for (const { child } of runs.splice(0)) if (child.exitCode === null) child.kill('SIGKILL');
});

/** The binary, run with `env` as its whole environment. */
function run(env: Record<string, string>): Run {
  const child = spawn(process.execPath, [MAIN], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const exited = new Promise<number | NodeJS.Signals | null>((resolve) =>
    child.on('exit', (code, signal) => resolve(code ?? signal)),
  );
  const started = { child, stdout: () => stdout, stderr: () => stderr, exited };
  runs.push(started);
  return started;
}

/** The binary, once it says where both its listeners listen. */
async function started(env: Record<string, string> = SETTINGS) {
  const binary = run(env);
  for (let tries = 0; tries < 500 && !/operator \S+\n/.test(binary.stdout()); tries++) {
    if (binary.child.exitCode !== null) throw new Error(`exited: ${binary.stderr()}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const port = (listener: string) =>
    Number(
      new RegExp(`^neuron_listening ${listener} 127\\.0\\.0\\.1:(\\d+)$`, 'm').exec(
        binary.stdout(),
      )?.[1],
    );
  return { ...binary, port: port('public'), operatorPort: port('operator') };
}

const at = (port: number, path: string) => send(port, new Request(`http://127.0.0.1${path}`));

describe('the binary', () => {
  it('logs the number of fleets and where it listens, and nothing else', async () => {
    const binary = await started();
    expect(binary.stdout()).toMatch(
      /^neuron_fleets 1\nneuron_listening public 127\.0\.0\.1:\d+\nneuron_listening operator 127\.0\.0\.1:\d+\n$/,
    );
    expect(binary.stderr()).toBe('');
  });

  it('serves the edge publicly, and the status and metrics on the operator listener alone', async () => {
    const binary = await started();
    expect((await at(binary.port, '/health')).status).toBe(200);
    const status = await at(binary.operatorPort, '/status');
    expect(await status.json()).toMatchObject({ fleets: [{ id: FLEET, link: 'down' }] });
    const metrics = await at(binary.operatorPort, '/metrics');
    expect(await metrics.text()).toContain(
      'neuron_edge_requests_total{operation="health",status="200"} 1\n',
    );
    for (const path of ['/status', '/metrics', '/v1/operator/status']) {
      expect((await at(binary.port, path)).status).toBe(404);
    }
  });

  it.each(['SIGTERM', 'SIGINT'] as const)('stops on %s and exits 0', async (signal) => {
    const binary = await started();
    binary.child.kill(signal);
    expect(await binary.exited).toBe(0);
    expect(binary.stdout()).toMatch(new RegExp(`\\nneuron_stopping ${signal}\\n$`));
    await expect(at(binary.port, '/health')).rejects.toThrow();
  });

  it.each([
    ['SIGTERM', 'SIGTERM'],
    ['SIGTERM', 'SIGINT'],
    ['SIGINT', 'SIGINT'],
  ] as const)(
    'exits 1 at once on %s and then %s, though a request is in flight',
    async (first, second) => {
      const binary = await started();
      const socket = connect(binary.port, '127.0.0.1');
      socket.on('error', () => undefined);
      // A body that never arrives: the request would hold the binary for all its grace.
      socket.write(
        `POST /v1/fleets/${FLEET}/sessions HTTP/1.1\r\nhost: a\r\ncontent-type: application/vnd.cerebryte.signed-object\r\ncontent-length: 100\r\n\r\n`,
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      const since = performance.now();
      binary.child.kill(first);
      await eventually(() => binary.stdout().endsWith(`neuron_stopping ${first}\n`));
      binary.child.kill(second);
      expect(await binary.exited).toBe(1);
      expect(performance.now() - since).toBeLessThan(2_000);
      socket.destroy();
    },
  );

  it('closes a connection that has sent no request at once on SIGTERM', async () => {
    const binary = await started();
    const idle = connect(binary.port, '127.0.0.1');
    idle.on('error', () => undefined);
    await new Promise((resolve) => idle.once('connect', resolve));
    const closed = new Promise((resolve) => idle.once('close', resolve));
    const since = performance.now();
    binary.child.kill('SIGTERM');
    await closed;
    expect(await binary.exited).toBe(0);
    expect(performance.now() - since).toBeLessThan(2_000);
  });
});

/** Until `check` holds, or two seconds have passed. */
async function eventually(check: () => boolean): Promise<void> {
  for (let tries = 0; tries < 200 && !check(); tries++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('an invalid setting', () => {
  it.each([
    ['NEURON_FLEETS unset', { NEURON_FLEETS: '' }, 'NEURON_FLEETS is not set'],
    [
      'NEURON_FLEETS not JSON',
      { NEURON_FLEETS: MARKER },
      'NEURON_FLEETS: fleet configuration is not JSON',
    ],
    [
      'NEURON_FLEETS with an invalid fleet',
      { NEURON_FLEETS: JSON.stringify({ fleets: [{ id: MARKER }] }) },
      'NEURON_FLEETS: fleet configuration: fleets.0.id is not valid (invalid_format)',
    ],
    [
      'NEURON_LISTEN not an address',
      { NEURON_LISTEN: `${MARKER}:8080` },
      'NEURON_LISTEN is not an IP address and a port, as 127.0.0.1:8080 or [::1]:8080',
    ],
    [
      'NEURON_OPERATOR_LISTEN not loopback',
      { NEURON_OPERATOR_LISTEN: '0.0.0.0:0' },
      'NEURON_OPERATOR_LISTEN is not a loopback address (127.0.0.0/8 or ::1): the operator listener is never public',
    ],
    [
      'NEURON_TRUSTED_PROXIES not addresses',
      { NEURON_TRUSTED_PROXIES: `127.0.0.1,${MARKER}` },
      'NEURON_TRUSTED_PROXIES: trusted proxies: entry 2 is not an IP address or a CIDR block',
    ],
    [
      'NEURON_TRUSTED_PROXIES trusting too many addresses',
      { NEURON_TRUSTED_PROXIES: '0.0.0.0/0' },
      'NEURON_TRUSTED_PROXIES: trusted proxies: entry 1 trusts too many addresses',
    ],
    [
      'NEURON_MAX_CONNECTIONS not an integer in range',
      { NEURON_MAX_CONNECTIONS: `${MARKER}` },
      'NEURON_MAX_CONNECTIONS is not an integer from 1 to 65535',
    ],
  ])('stops the binary, %s, exiting 1 and quoting nothing', async (_, settings, message) => {
    const binary = run({ ...SETTINGS, ...settings });
    expect(await binary.exited).toBe(1);
    expect(binary.stderr()).toBe(`neuron_config_error ${message}\n`);
    expect(binary.stdout()).toBe('');
  });

  it('stops the binary, a listener that cannot listen, exiting 1 with its code alone', async () => {
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve));
    const { port } = taken.address() as { port: number };
    try {
      const binary = run({ ...SETTINGS, NEURON_OPERATOR_LISTEN: `127.0.0.1:${port}` });
      expect(await binary.exited).toBe(1);
      expect(binary.stderr()).toBe('neuron_listen_error EADDRINUSE\n');
      expect(binary.stdout()).toBe('');
    } finally {
      taken.close();
    }
  });
});
