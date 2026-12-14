import { readFile } from 'node:fs/promises';

import { atomicWrite } from '@zukhruf/fs';

import { hasCode, isRecord } from './guards.ts';
import { LockFileError } from './lock-file-error.ts';
import type { RelativePath } from './stage.ts';

export const lockVersion = 2;

/** A plain path or package name with its fingerprint. */
export type Fingerprints = Readonly<Record<string, string>>;

/** What a stage's last successful run used and made. */
export type LockEntry = {
  readonly definition: string;
  readonly modules: Fingerprints;
  /**
   * Each package by name with the sha256 of its installed bytes (ADR 0011).
   * A value with no "sha256:" prefix is the version that a lock of format 1
   * recorded: a package that the migration found at another version keeps
   * it until its stage runs.
   */
  readonly packages: Fingerprints;
  readonly inputs: Fingerprints;
  readonly outputs: Fingerprints;
};

/**
 * The lock as plan reads it. A lock of format 1 has the same entries, each
 * package by its version, and is migrated against the packages installed now;
 * a lock of another format is compared with nothing.
 */
export type Lock =
  | { readonly kind: 'absent' }
  | { readonly kind: 'other-format'; readonly found: number }
  | {
      readonly kind: 'versioned' | 'current';
      readonly stages: Readonly<Record<string, LockEntry>>;
    };

export async function readLock(
  path: string,
  shown: RelativePath,
): Promise<Lock> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return { kind: 'absent' };
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new LockFileError(shown, 'is not JSON', { cause: error });
  }
  if (!isRecord(parsed) || typeof parsed.version !== 'number')
    throw new LockFileError(shown, 'has no numeric "version"');
  if (parsed.version !== lockVersion && parsed.version !== 1)
    return { kind: 'other-format', found: parsed.version };
  if (!isRecord(parsed.stages))
    throw new LockFileError(shown, 'has no "stages" object');
  const stages: Record<string, LockEntry> = {};
  for (const [name, value] of Object.entries(parsed.stages)) {
    const entry = lockEntry(value);
    if (typeof entry === 'string')
      throw new LockFileError(shown, `has a stage "${name}" ${entry}`);
    stages[name] = entry;
  }
  return {
    kind: parsed.version === lockVersion ? 'current' : 'versioned',
    stages,
  };
}

// The entry, or why it is not one.
function lockEntry(value: unknown): LockEntry | string {
  if (!isRecord(value)) return 'that is not an object';
  const { definition, modules, packages, inputs, outputs } = value;
  if (typeof definition !== 'string')
    return 'whose "definition" is not a string';
  if (!isFingerprints(modules)) return notFingerprints('modules');
  if (!isFingerprints(packages)) return notFingerprints('packages');
  if (!isFingerprints(inputs)) return notFingerprints('inputs');
  if (!isFingerprints(outputs)) return notFingerprints('outputs');
  return { definition, modules, packages, inputs, outputs };
}

function notFingerprints(field: string): string {
  return `whose "${field}" is not an object of strings`;
}

function isFingerprints(value: unknown): value is Fingerprints {
  return (
    isRecord(value) &&
    Object.values(value).every((fingerprint) => typeof fingerprint === 'string')
  );
}

/**
 * Writes the lock in one step. The stages and the keys of each set are
 * sorted, so a run that changed nothing writes the same bytes.
 */
export async function writeLock(
  path: string,
  stages: ReadonlyMap<string, LockEntry>,
): Promise<void> {
  const sorted = [...stages].sort(([a], [b]) => (a < b ? -1 : 1));
  const lock = {
    version: lockVersion,
    stages: Object.fromEntries(
      sorted.map(([name, entry]) => [
        name,
        {
          definition: entry.definition,
          modules: sortedKeys(entry.modules),
          packages: sortedKeys(entry.packages),
          inputs: sortedKeys(entry.inputs),
          outputs: sortedKeys(entry.outputs),
        },
      ]),
    ),
  };
  await atomicWrite(path, `${JSON.stringify(lock, null, 2)}\n`, {
    clock: globalThis,
  });
}

function sortedKeys(fingerprints: Fingerprints): Fingerprints {
  return Object.fromEntries(
    Object.entries(fingerprints).sort(([a], [b]) => (a < b ? -1 : 1)),
  );
}
