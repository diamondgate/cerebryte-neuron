// Bundles the generic binary into one file, dist/neuron.mjs, for Node 24: src/main.ts with core
// and its dependencies, from their source, so that no build comes first. Usage:
//   node scripts/bundle.mjs
//
// The bundle is not minified, so that it can be read and checked. It may import Node's built-in
// modules, by their node: names, and nothing else: the build fails on any other import, so the
// file runs with no node_modules beside it. Neuron's own licence, the repo's LICENSE, and that of
// each third-party package bundled are copied to the end of the file, and the build fails for a
// package whose licence it cannot find.
import { build } from 'esbuild';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const outfile = join(root, 'dist', 'neuron.mjs');

const BANNER = `// neuron.mjs: the generic binary of Cerebryte Neuron, bundled for Node.js 24.
// Source: https://github.com/diamondgate/cerebryte-neuron (Apache-2.0); run it as \`node neuron.mjs\`,
// configured by its environment alone (docs/deploy-generic.md). Its licence, and those of the
// third-party packages bundled into it, are at the end of this file.`;

const result = await build({
  absWorkingDir: root,
  entryPoints: ['src/main.ts'],
  outfile,
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  // Core's development condition is its TypeScript source, as the Worker bundles it. A package's
  // ES module build before its CommonJS one, as for the Worker too, so that zod, which both
  // import, is bundled once.
  conditions: ['development'],
  mainFields: ['module', 'main'],
  minify: false,
  legalComments: 'eof',
  banner: { js: BANNER },
  metafile: true,
  write: false,
  logLevel: 'warning',
});

const problems = [];
const output = result.outputFiles.find((file) => file.path === outfile);
const imports = result.metafile.outputs[relative(root, outfile).split(sep).join('/')]?.imports;
if (output === undefined || imports === undefined) {
  problems.push('esbuild wrote no dist/neuron.mjs');
} else {
  for (const { path, kind, external } of imports) {
    if (!external || !path.startsWith('node:') || kind === 'require-call') {
      problems.push(`the bundle imports ${path} (${kind}): only node: built-ins may stay imports`);
    }
  }
}

/** A licence's text as a comment the bundle can carry. */
const notice = (title, text) => `/*! ${title}\n\n${text.trim().replaceAll('*/', '* /')}\n*/`;

const notices = [];
for (const directory of bundledPackages(Object.keys(result.metafile.inputs))) {
  const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
  const licence = readdirSync(directory).find((name) => /^licen[cs]e(\.(md|txt))?$/i.test(name));
  if (licence === undefined) {
    problems.push(`${manifest.name} has no licence file to bundle`);
    continue;
  }
  const text = readFileSync(join(directory, licence), 'utf8');
  notices.push(notice(`${manifest.name}@${manifest.version} (${manifest.license})`, text));
}

if (problems.length > 0) {
  for (const problem of problems) process.stderr.write(`bundle: ${problem}\n`);
  process.exit(1);
}
mkdirSync(dirname(outfile), { recursive: true });
const own = notice(
  'Cerebryte Neuron (Apache-2.0)',
  readFileSync(join(root, '../../LICENSE'), 'utf8'),
);
writeFileSync(outfile, `${output.text}\n${[own, ...notices].join('\n\n')}\n`);
process.stdout.write(
  `bundle: ${relative(process.cwd(), outfile)}, Neuron's licence and ${notices.length} third-party ones\n`,
);

/** The directory of each package under node_modules that `inputs`, paths esbuild read, come from. */
function bundledPackages(inputs) {
  const directories = new Set();
  for (const input of inputs) {
    const parts = input.split('/');
    const at = parts.lastIndexOf('node_modules');
    if (at === -1) continue;
    const length = parts[at + 1]?.startsWith('@') ? 3 : 2;
    directories.add(join(root, ...parts.slice(0, at + length)));
  }
  return [...directories].sort();
}
