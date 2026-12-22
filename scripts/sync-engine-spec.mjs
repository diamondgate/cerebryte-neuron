// Re-vendors every file listed in spec/engine/PIN.json from the engine repo at <commit>
// and rewrites PIN.json with that commit and the new hashes.
// Usage: node scripts/sync-engine-spec.mjs <40-character commit sha>
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { URL } from 'node:url';

const specDir = new URL('../spec/engine/', import.meta.url);
const pinUrl = new URL('PIN.json', specDir);

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

const commit = process.argv[2] ?? '';
if (!/^[0-9a-f]{40}$/.test(commit)) {
  fail('Usage: node scripts/sync-engine-spec.mjs <commit> (40 lowercase hex characters)');
}

const pin = JSON.parse(readFileSync(pinUrl, 'utf8'));
const downloads = [];

// Download everything before writing anything, so a failed fetch leaves the pin untouched.
for (const [name, { source, sha256: previous }] of Object.entries(pin.files)) {
  if (!/^\w[\w.-]*$/.test(name) || name === 'PIN.json' || name === 'README.md') {
    fail(`Refusing vendored name ${JSON.stringify(name)} in PIN.json`);
  }
  const url = `https://raw.githubusercontent.com/${pin.repository}/${commit}/${source}`;
  const response = await globalThis.fetch(url);
  if (!response.ok) {
    fail(`GET ${url} failed: HTTP ${response.status}`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  downloads.push({ name, source, bytes, sha256, previous });
}

for (const { name, bytes } of downloads) {
  writeFileSync(new URL(name, specDir), bytes);
}
const files = Object.fromEntries(
  downloads.map(({ name, source, sha256 }) => [name, { source, sha256 }]),
);
writeFileSync(pinUrl, `${JSON.stringify({ ...pin, commit, files }, null, 2)}\n`);

process.stdout.write(`${pin.repository}: ${pin.commit} -> ${commit}\n`);
for (const { name, sha256, previous } of downloads) {
  process.stdout.write(
    sha256 === previous ? `  ${name}: unchanged\n` : `  ${name}: ${previous} -> ${sha256}\n`,
  );
}
