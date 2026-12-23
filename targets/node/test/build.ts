// Builds the binary, and core with it, as `npm run typecheck` does, so that test/main.test.ts runs
// dist/main.js as it is built from the source under test, never a stale one.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export default function setup(): void {
  const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
  const project = fileURLToPath(new URL('../tsconfig.json', import.meta.url));
  execFileSync(process.execPath, [tsc, '--build', project], { stdio: 'inherit' });
}
