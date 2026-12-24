import { readFile } from 'node:fs/promises';

import { atomicWrite, isErrno } from '@zukhruf/fs';

import { isRecord, isRemovalPolicy } from './guards.ts';
import { LockFileError } from './lock-file-error.ts';
import { pathProblem } from './paths.ts';
import type { RelativePath, RemovalPolicy } from './stage.ts';

const lockVersion = 3;

const remedy =
  'restore it from version control, or delete it, and every stage runs again';

/** A plain path or package name with its fingerprint. */
export type Fingerprints = Readonly<Record<string, string>>;

/** What a stage's last successful run used and made. */
export type LockEntry = {
  /**
   * The stage's policy at the last run of the pipeline: a prune needs it when
   * the declaration is gone (ADR 0013).
   */
  readonly removalPolicy: RemovalPolicy;
  readonly definition: string;
  readonly modules: Fingerprints;
  /** Each package by name with the sha256 of its installed bytes (ADR 0011). */
  readonly packages: Fingerprints;
  readonly inputs: Fingerprints;
  readonly outputs: Fingerprints;
  /**
   * The files of earlier runs that the last run no longer lists in `outputs`,
   * as they were recorded. Not compared: they make no stage stale.
   */
  readonly formerOutputs: Fingerprints;
};

/** The entries of the lock by stage name: none when there is no lock file. */
export async function readLock(
  path: string,
  shown: RelativePath,
): Promise<Map<string, LockEntry>> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return new Map();
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new LockFileError(shown, `is not JSON: ${remedy}`, { cause: error });
  }
  if (!isRecord(parsed) || typeof parsed.version !== 'number')
    throw new LockFileError(shown, `has no numeric "version": ${remedy}`);
  if (parsed.version !== lockVersion)
    throw new LockFileError(
      shown,
      `is of format ${parsed.version}, and this version of the package reads only format ${lockVersion}: convert it once as "Commit the lock file" of the README of @zukhruf/incremental says, or delete it, and every stage runs again`,
    );
  if (!isRecord(parsed.stages))
    throw new LockFileError(shown, `has no "stages" object: ${remedy}`);
  const stages = new Map<string, LockEntry>();
  for (const [name, value] of Object.entries(parsed.stages)) {
    const entry = lockEntry(value);
    if (typeof entry === 'string')
      throw new LockFileError(
        shown,
        `has a stage "${name}" ${entry}: ${remedy}`,
      );
    stages.set(name, entry);
  }
  return stages;
}

// The entry, or why it is not one.
function lockEntry(value: unknown): LockEntry | string {
  if (!isRecord(value)) return 'that is not an object';
  const {
    removalPolicy,
    definition,
    modules,
    packages,
    inputs,
    outputs,
    formerOutputs,
  } = value;
  if (!isRemovalPolicy(removalPolicy))
    return 'whose "removalPolicy" is not "delete" or "retain"';
  if (typeof definition !== 'string')
    return 'whose "definition" is not a string';
  if (!isFingerprints(modules)) return notFingerprints('modules');
  if (!isFingerprints(packages)) return notFingerprints('packages');
  if (!isFingerprints(inputs)) return notFingerprints('inputs');
  if (!isFingerprints(outputs)) return notFingerprints('outputs');
  if (!isFingerprints(formerOutputs)) return notFingerprints('formerOutputs');
  // A prune deletes these paths, so each must be under the root.
  for (const path of [...Object.keys(outputs), ...Object.keys(formerOutputs)]) {
    const problem = pathProblem(path);
    if (problem !== undefined)
      return `that records the output "${path}", which ${problem}`;
  }
  return {
    removalPolicy,
    definition,
    modules,
    packages,
    inputs,
    outputs,
    formerOutputs,
  };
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
          removalPolicy: entry.removalPolicy,
          definition: entry.definition,
          modules: sortedKeys(entry.modules),
          packages: sortedKeys(entry.packages),
          inputs: sortedKeys(entry.inputs),
          outputs: sortedKeys(entry.outputs),
          formerOutputs: sortedKeys(entry.formerOutputs),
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
