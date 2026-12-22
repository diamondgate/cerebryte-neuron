// Re-vendors every file listed in spec/engine/PIN.json from the engine repo at <commit> and
// rewrites PIN.json with that commit and the new hashes. With --verify, writes nothing: downloads
// every listed file at the pinned commit and fails unless each matches its pinned sha256.
// Usage: node scripts/sync-engine-spec.mjs <40-character commit sha>
//        node scripts/sync-engine-spec.mjs --verify
import { writeFileSync } from 'node:fs';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { URL } from 'node:url';
import { isCommit, pinUrl, rawUrl, readPin, sha256, specDir } from './engine-spec-pin.mjs';

const ATTEMPTS = 4;
const TIMEOUT_MS = 30_000;

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

/** GET with no redirects, retrying network errors, timeouts and 5xx with backoff. */
async function download(url) {
  for (let attempt = 1; ; attempt++) {
    let reason;
    try {
      const response = await globalThis.fetch(url, {
        redirect: 'error',
        signal: globalThis.AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.ok) return new Uint8Array(await response.arrayBuffer());
      if (response.status < 500) fail(`GET ${url} failed: HTTP ${response.status}`);
      reason = `HTTP ${response.status}`;
    } catch (error) {
      reason = error?.cause?.message ?? error?.message ?? String(error);
    }
    if (attempt === ATTEMPTS) fail(`GET ${url} failed after ${ATTEMPTS} attempts: ${reason}`);
    process.stderr.write(`GET ${url}: ${reason}; retrying\n`);
    await sleep(1000 * 2 ** attempt);
  }
}

const argument = process.argv[2] ?? '';
const verify = argument === '--verify';
if (!verify && !isCommit(argument)) {
  fail(
    'Usage: node scripts/sync-engine-spec.mjs <commit> (40 lowercase hex characters) | --verify',
  );
}

const { pin, problems } = readPin();
if (problems.length > 0) fail(`PIN.json is invalid:\n  ${problems.join('\n  ')}`);
const commit = verify ? pin.commit : argument;

// Download everything before writing anything, so a failed fetch leaves the pin untouched.
const downloads = [];
for (const [name, { source, sha256: previous }] of Object.entries(pin.files)) {
  const bytes = await download(rawUrl(pin.repository, commit, source));
  downloads.push({ name, source, bytes, sha256: sha256(bytes), previous });
}

if (verify) {
  const mismatched = downloads.filter(({ sha256: actual, previous }) => actual !== previous);
  for (const { name, sha256: actual, previous } of mismatched) {
    process.stderr.write(`${name}: engine repo has ${actual}, PIN.json pins ${previous}\n`);
  }
  if (mismatched.length > 0) fail(`Engine spec does not match ${pin.repository}@${commit}`);
  process.stdout.write(
    `Engine spec matches ${pin.repository}@${commit}: ${downloads.length} file(s)\n`,
  );
  process.exit(0);
}

for (const { name, bytes } of downloads) {
  writeFileSync(new URL(name, specDir), bytes);
}
const files = Object.fromEntries(
  downloads.map(({ name, source, sha256: hash }) => [name, { source, sha256: hash }]),
);
writeFileSync(pinUrl, `${JSON.stringify({ ...pin, commit, files }, null, 2)}\n`);

process.stdout.write(`${pin.repository}: ${pin.commit} -> ${commit}\n`);
for (const { name, sha256: hash, previous } of downloads) {
  process.stdout.write(
    hash === previous ? `  ${name}: unchanged\n` : `  ${name}: ${previous} -> ${hash}\n`,
  );
}
