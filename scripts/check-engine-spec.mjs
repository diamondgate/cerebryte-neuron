// Offline check that spec/engine holds exactly the files PIN.json lists, byte for byte.
// Usage: node scripts/check-engine-spec.mjs
import { readdirSync, readFileSync } from 'node:fs';
import process from 'node:process';
import { URL } from 'node:url';
import { readPin, sha256, specDir } from './engine-spec-pin.mjs';

const { pin, problems } = readPin();

if (problems.length === 0) {
  for (const [name, entry] of Object.entries(pin.files)) {
    let bytes;
    try {
      bytes = readFileSync(new URL(name, specDir));
    } catch {
      problems.push(`${name} is listed in PIN.json but missing`);
      continue;
    }
    const actual = sha256(bytes);
    if (actual !== entry.sha256) {
      problems.push(`${name} has sha256 ${actual}, PIN.json expects ${entry.sha256}`);
    }
  }
  for (const name of readdirSync(specDir)) {
    if (name !== 'PIN.json' && name !== 'README.md' && !Object.hasOwn(pin.files, name)) {
      problems.push(`${name} is in spec/engine but not listed in PIN.json`);
    }
  }
}

if (problems.length > 0) {
  process.stderr.write(
    'Engine spec pin broken (spec/engine must match the engine repo at the pinned commit):\n' +
      problems.map((problem) => `  ${problem}\n`).join('') +
      'Update it with: node scripts/sync-engine-spec.mjs <commit>\n',
  );
  process.exit(1);
}

process.stdout.write(
  `Engine spec pin intact: ${Object.keys(pin.files).length} file(s) at ${pin.repository}@${pin.commit}\n`,
);
