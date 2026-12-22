// Offline check that spec/engine holds exactly the files PIN.json lists, byte for byte.
// Usage: node scripts/check-engine-spec.mjs
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import process from 'node:process';
import { URL } from 'node:url';

const specDir = new URL('../spec/engine/', import.meta.url);
const ownFiles = new Set(['PIN.json', 'README.md']);

const pin = JSON.parse(readFileSync(new URL('PIN.json', specDir), 'utf8'));
const problems = [];

if (!/^[0-9a-f]{40}$/.test(pin.commit)) {
  problems.push(`PIN.json commit is not 40 lowercase hex characters: ${pin.commit}`);
}

for (const [name, { sha256 }] of Object.entries(pin.files)) {
  let bytes;
  try {
    bytes = readFileSync(new URL(name, specDir));
  } catch {
    problems.push(`${name} is listed in PIN.json but missing`);
    continue;
  }
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== sha256) {
    problems.push(`${name} has sha256 ${actual}, PIN.json expects ${sha256}`);
  }
}

for (const name of readdirSync(specDir)) {
  if (!ownFiles.has(name) && !Object.hasOwn(pin.files, name)) {
    problems.push(`${name} is in spec/engine but not listed in PIN.json`);
  }
}

if (problems.length > 0) {
  process.stderr.write(
    `Engine spec pin broken (spec/engine must match ${pin.repository} at the pinned commit):\n` +
      problems.map((problem) => `  ${problem}\n`).join('') +
      'Update it with: node scripts/sync-engine-spec.mjs <commit>\n',
  );
  process.exit(1);
}

process.stdout.write(
  `Engine spec pin intact: ${Object.keys(pin.files).length} file(s) at ${pin.repository}@${pin.commit}\n`,
);
