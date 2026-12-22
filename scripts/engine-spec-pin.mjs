// Reads and validates spec/engine/PIN.json; shared by check-engine-spec.mjs and sync-engine-spec.mjs.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';

export const specDir = new URL('../spec/engine/', import.meta.url);
export const pinUrl = new URL('PIN.json', specDir);

const ownFiles = new Set(['pin.json', 'readme.md']);
const isOwnFile = (name) => ownFiles.has(name.toLowerCase());
export const isCommit = (value) => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);

const isRepository = (value) =>
  typeof value === 'string' && /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(value);
const isSha256 = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const isVendoredName = (name) => /^\w[\w.-]*$/.test(name) && !isOwnFile(name);
// Relative, with no empty, '.' or '..' segment; the segment alphabet also excludes '%', '\', '?' and '#'.
const isSource = (value) =>
  typeof value === 'string' &&
  value.split('/').every((segment) => /^[\w.-]+$/.test(segment) && !/^\.\.?$/.test(segment));

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** PIN.json, or a list of what is wrong with it. */
export function readPin() {
  const pin = JSON.parse(readFileSync(pinUrl, 'utf8'));
  const problems = [];
  if (!isRepository(pin.repository))
    problems.push(`repository is not owner/name: ${pin.repository}`);
  if (!isCommit(pin.commit))
    problems.push(`commit is not 40 lowercase hex characters: ${pin.commit}`);
  if (typeof pin.files !== 'object' || pin.files === null) problems.push('files is not an object');
  for (const [name, entry] of Object.entries(pin.files ?? {})) {
    if (!isVendoredName(name)) problems.push(`${JSON.stringify(name)} is not a vendored file name`);
    if (!isSource(entry?.source)) problems.push(`${name}: source is not a safe relative path`);
    if (!isSha256(entry?.sha256))
      problems.push(`${name}: sha256 is not 64 lowercase hex characters`);
  }
  return { pin, problems };
}

/** The raw.githubusercontent.com URL of `source` at `commit`, refusing anything outside that tree. */
export function rawUrl(repository, commit, source) {
  const url = `https://raw.githubusercontent.com/${repository}/${commit}/${source}`;
  if (!new URL(url).pathname.startsWith(`/${repository}/${commit}/`)) {
    throw new Error(`refusing ${url}: it leaves ${repository} at ${commit}`);
  }
  return url;
}
