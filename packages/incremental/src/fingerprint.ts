import { createHash, hash } from 'node:crypto';
import { type Stats, createReadStream } from 'node:fs';
import { glob, readdir, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';

import { hasCode } from './guards.ts';
import type { Input, JsonValue, RelativePath } from './stage.ts';

/** The fingerprint of a definition: sha256 of its canonical JSON. */
export function definitionFingerprint(definition: JsonValue): string {
  return `sha256:${hash('sha256', canonicalJson(definition))}`;
}

// The canonical JSON of RFC 8785: object keys sorted by UTF-16 code units, no
// white space. Strike 2 of this knowledge: the first is
// packages/vector-decisions/src/service/canonical-json.ts, which takes
// unknown values; this one takes a JsonValue only.
function canonicalJson(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && value !== null)
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(',')}}`;
  return JSON.stringify(value);
}

export function runtime(): string {
  return `node ${process.version} ${process.platform} ${process.arch}`;
}

export async function fileFingerprint(path: string): Promise<string> {
  const sha256 = createHash('sha256');
  await pipeline(createReadStream(path), sha256);
  return `sha256:${sha256.digest('hex')}`;
}

/** Each file of the inputs, by its path under the root, with its sha256. */
export async function inputFingerprints(
  root: string,
  inputs: readonly Input[],
): Promise<Map<RelativePath, string>> {
  const files = new Set<string>();
  for (const input of inputs) {
    if (typeof input === 'string') {
      for (const file of await filesAt(root, input)) files.add(file);
      continue;
    }
    for await (const entry of glob(input.glob, {
      cwd: root,
      exclude: [...(input.exclude ?? [])],
      withFileTypes: true,
    }))
      if (entry.isFile())
        files.add(
          posixPath(relative(root, join(entry.parentPath, entry.name))),
        );
  }
  return fingerprintsOf(root, files);
}

/** Each file of the outputs, by its path under the root, with its sha256. */
export async function outputFingerprints(
  root: string,
  outputs: readonly RelativePath[],
): Promise<Map<RelativePath, string>> {
  const files = new Set<string>();
  for (const output of outputs)
    for (const file of await filesAt(root, output)) files.add(file);
  return fingerprintsOf(root, files);
}

// The file at a path, or every file under a folder; none when it is missing.
async function filesAt(
  root: string,
  path: RelativePath,
): Promise<RelativePath[]> {
  const absolute = join(root, path);
  let stats: Stats;
  try {
    stats = await stat(absolute);
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return [];
    throw error;
  }
  if (stats.isFile()) return [posixPath(relative(root, absolute))];
  if (!stats.isDirectory()) return [];
  const entries = await readdir(absolute, {
    recursive: true,
    withFileTypes: true,
  });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) =>
      posixPath(relative(root, join(entry.parentPath, entry.name))),
    );
}

async function fingerprintsOf(
  root: string,
  files: ReadonlySet<RelativePath>,
): Promise<Map<RelativePath, string>> {
  const fingerprints = new Map<RelativePath, string>();
  for (const file of [...files].sort())
    fingerprints.set(file, await fileFingerprint(join(root, file)));
  return fingerprints;
}

export function posixPath(path: string): RelativePath {
  return path.split(sep).join('/');
}
