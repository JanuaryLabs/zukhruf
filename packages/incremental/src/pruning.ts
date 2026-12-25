import { basename, join, resolve } from 'node:path';

import { containsPath } from '@zukhruf/fs';

import { DiskNameError } from './disk-name-error.ts';
import { realPath } from './disk-names.ts';
import { FileIdentityError } from './file-identity-error.ts';
import { type Found, find } from './found.ts';
import type { HeldPaths } from './held-files.ts';
import { isUnresolvable, locate } from './location.ts';
import type { Fingerprints, LockEntry } from './lock.ts';
import { inside } from './paths.ts';
import type { PruneFile, PruneSelection, PruneStep } from './prune-plan.ts';
import type { RelativePath, RemovalPolicy } from './stage.ts';
import { UnknownTargetError } from './unknown-target-error.ts';
import { type Use, type Uses, readUses } from './uses.ts';

/** What a prune reads of a stage of the pipeline's list. */
export type DeclaredStage = {
  readonly removalPolicy: RemovalPolicy;
  readonly outputs: readonly RelativePath[];
  /** The inputs that are paths. A glob is no use of a file (ADR 0013). */
  readonly inputPaths: readonly RelativePath[];
  /** The entry modules that are files, as absolute paths. */
  readonly code: readonly string[];
};

/** A path where a recorded file is: its own, or one where a prune held it. */
type Place = { readonly recorded: RelativePath; readonly path: RelativePath };

/**
 * A stage whose lock entry records files that it no longer declares, or files
 * that a killed or failed prune held.
 */
type PrunableStage = {
  readonly name: string;
  readonly policy: RemovalPolicy;
  readonly declared: boolean;
  /** Those that it no longer declares, each with its recorded fingerprint. */
  readonly files: ReadonlyMap<RelativePath, string>;
  /** Where to look for those, and for each recorded file that is held. */
  readonly places: readonly Place[];
  /** The recorded files that stay on the disk, once they are decided. */
  readonly left: Set<RelativePath>;
};

/**
 * The decisions of ADR 0013 over one lock and one list of stages. planPrune
 * lists them and prune acts on them, one stage after the other in the order of
 * `stages`: decide its files, then settle its entry.
 */
export class Pruning {
  /** The selected stages, by name. */
  readonly stages: readonly PrunableStage[];
  readonly #root: string;
  readonly #declared: ReadonlyMap<string, DeclaredStage>;
  readonly #targets: PruneSelection['targets'];
  readonly #lock: ReadonlyMap<string, LockEntry>;
  readonly #held: HeldPaths;
  // The files whose records are being pruned, by the name of their stage.
  readonly #pruned: ReadonlyMap<string, PrunableStage['files']>;
  readonly #entries: Map<string, LockEntry>;
  // What the stages that stay use. A prune changes none of it, and the file
  // lock keeps each run away, so the first need reads it once.
  #uses: Uses | undefined;
  // The real path of each file whose fate was `delete`. A plan deletes nothing,
  // and must not list the file again under another name.
  readonly #deleted = new Set<string>();
  // The fingerprint of each of them, by its recorded name: a link to the file
  // leads there, and no longer finds the bytes.
  readonly #deletedBytes = new Map<string, string>();

  constructor(options: {
    readonly root: string;
    readonly lock: ReadonlyMap<string, LockEntry>;
    /** What earlier prunes left of the files that the lock records. */
    readonly held: HeldPaths;
    readonly declared: ReadonlyMap<string, DeclaredStage>;
    readonly targets: PruneSelection['targets'];
  }) {
    const { root, lock, held, declared, targets } = options;
    const prunable = prunableStages(lock, declared, held);
    const names = prunable.map(({ name }) => name);
    for (const target of targets ?? [])
      if (!names.includes(target))
        throw new UnknownTargetError(target, names, 'prunable');
    this.stages = prunable.filter(
      ({ name }) => targets === undefined || targets.includes(name),
    );
    this.#root = root;
    this.#declared = declared;
    this.#targets = targets;
    this.#lock = lock;
    this.#held = held;
    this.#pruned = new Map(
      this.stages
        .filter(({ policy }) => policy === 'delete')
        .map(({ name, files }) => [name, files]),
    );
    this.#entries = new Map(lock);
  }

  /** The entries of the lock, as the settled stages leave them. */
  get entries(): ReadonlyMap<string, LockEntry> {
    return this.#entries;
  }

  /**
   * The fate of each file of a `delete` stage, given once it is settled.
   * `remove` deletes what was found, or says that the path holds something else
   * by now; a plan answers true and deletes nothing.
   */
  async *files(
    stage: PrunableStage,
    remove: (found: Found) => Promise<boolean>,
  ): AsyncGenerator<PruneFile> {
    for (const place of stage.places) {
      const { recorded, path } = place;
      let fate = await this.#settleFile(stage, place, remove);
      // Something changed the path after it was read: the disk decides again.
      if (fate === 'changed')
        fate = await this.#settleFile(stage, place, remove);
      if (fate === 'changed') fate = { action: 'leave', path, why: 'modified' };
      if (fate === undefined) continue;
      if (fate.action === 'leave') stage.left.add(recorded);
      yield fate;
    }
  }

  // Undefined when there is no file to list. A held file is decided as the file
  // that it was, so its recorded name counts beside the one that it has now.
  async #settleFile(
    stage: PrunableStage,
    { recorded, path }: Place,
    remove: (found: Found) => Promise<boolean>,
  ): Promise<PruneFile | 'changed' | undefined> {
    const modified: PruneFile = { action: 'leave', path, why: 'modified' };
    const location = await locate(join(this.#root, path));
    if (location === undefined) return undefined;
    if (location === 'unreachable') return modified;
    const { entry, targetFolder } = location;
    if (this.#deleted.has(entry)) return undefined;
    await using found = await find(entry, (link) => this.#deletedTarget(link));
    if (found === undefined) return 'changed';
    const root = await realPath(this.#root);
    // Both folders are UTF-8, so a root that is not holds neither.
    if (
      root.kind === 'not-utf8' ||
      !containsPath(root.text, entry) ||
      !containsPath(root.text, targetFolder)
    )
      return { action: 'leave', path, why: 'outside' };
    const uses = await this.#usesOnDisk();
    const marks = await uses.marksOf(location, basename(recorded));
    if (marks === undefined) return 'changed';
    const by = uses.firstUserOf(marks);
    if (by !== undefined) return { action: 'leave', path, why: 'used', by };
    const { fingerprint } = found;
    if (fingerprint === undefined) return modified;
    // The first pruned stage whose record has these bytes deletes the file.
    const owner = this.stages.find(
      ({ policy, files }) =>
        policy === 'delete' && files.get(recorded) === fingerprint,
    );
    if (owner === undefined) return modified;
    if (owner !== stage) return undefined;
    if (!(await remove(found))) return 'changed';
    this.#deleted.add(entry);
    this.#deletedBytes.set(marks.recordedName, fingerprint);
    return { action: 'delete', path };
  }

  /** The files of a `retain` stage that are on the disk. */
  async retained(stage: PrunableStage): Promise<RelativePath[]> {
    const paths: RelativePath[] = [];
    for (const { recorded, path } of stage.places)
      if ((await locate(join(this.#root, path))) !== undefined) {
        stage.left.add(recorded);
        paths.push(path);
      }
    return paths;
  }

  /**
   * Drops the records of a stage that are safe to forget, once its files are
   * decided. A file that stays on the disk is safe when another entry has it as
   * an output, and for a `retain` stage only when that entry's stage is `retain`
   * too: the strictest policy wins while the file is there. An undeclared
   * stage's entry goes as a whole; a declared stage loses its former outputs one
   * by one.
   */
  settle(stage: PrunableStage): PruneStep['entry'] {
    const named = this.#targets?.includes(stage.name) ?? false;
    const entry = this.#entries.get(stage.name);
    if (entry === undefined || (stage.policy === 'retain' && !named))
      return 'keep';
    const safe = (path: RelativePath) =>
      !stage.left.has(path) ||
      [...this.#entries].some(
        ([name, other]) =>
          name !== stage.name &&
          recordsOutput(other, path) &&
          (stage.policy === 'delete' ||
            (this.#declared.get(name)?.removalPolicy ?? other.removalPolicy) ===
              'retain'),
      );
    if (!stage.declared) {
      if (!stage.files.keys().every(safe)) return 'keep';
      this.#entries.delete(stage.name);
      return 'forget';
    }
    const former = Object.entries(entry.formerOutputs);
    const kept = former.filter(
      ([path]) => !stage.files.has(path) || !safe(path),
    );
    if (kept.length < former.length)
      this.#entries.set(stage.name, {
        ...entry,
        formerOutputs: Object.fromEntries(kept),
      });
    return 'keep';
  }

  async #usesOnDisk(): Promise<Uses> {
    this.#uses ??= await readUses(this.#root, this.#stayingUses(), this.#held);
    return this.#uses;
  }

  // The bytes that a link which leads to nothing had, when this prune deleted
  // the file that it led to.
  async #deletedTarget(link: string): Promise<string | undefined> {
    const uses = await this.#usesOnDisk();
    let names;
    try {
      names = await uses.emptyNamesFrom(link);
    } catch (error) {
      // No use goes there, so the link stays, as each link whose bytes cannot
      // be read. While the target was there, no look at the link followed it
      // one step at a time, so such an error comes only now.
      if (
        error instanceof DiskNameError ||
        error instanceof FileIdentityError ||
        isUnresolvable(error)
      )
        return undefined;
      throw error;
    }
    return names
      .values()
      .map((name) => this.#deletedBytes.get(name))
      .find((fingerprint) => fingerprint !== undefined);
  }

  // What each declared stage declares, and what the lock records of the
  // stages that stay. The lock holds the files that a glob matched and not the
  // glob, so an input of an undeclared stage counts whatever matched it, and
  // one of a declared stage counts only when it declares the path. The modules
  // of a declared stage, and the recorded files that it still declares, count
  // also while its dropped outputs are pruned.
  *#stayingUses(): Generator<Use> {
    const file = (by: string, path: string): Use => ({
      by,
      kind: 'file',
      path: resolve(this.#root, path),
    });
    for (const [by, { outputs, inputPaths, code }] of this.#declared) {
      for (const path of outputs)
        yield { by, kind: 'output', path: resolve(this.#root, path) };
      for (const path of [...inputPaths, ...code]) yield file(by, path);
    }
    for (const [by, entry] of this.#lock) {
      const declared = this.#declared.has(by);
      const pruned = this.#pruned.get(by);
      const paths = Object.keys(recordedFiles(entry)).filter(
        (path) => !pruned?.has(path),
      );
      if (declared || pruned === undefined)
        paths.push(...Object.keys(entry.modules));
      if (!declared && pruned === undefined)
        paths.push(...Object.keys(entry.inputs));
      for (const path of paths) yield file(by, path);
    }
  }
}

function recordsOutput(entry: LockEntry, path: RelativePath): boolean {
  return (
    Object.hasOwn(entry.outputs, path) ||
    Object.hasOwn(entry.formerOutputs, path)
  );
}

/** Each file that an entry records, with its fingerprint. */
export function recordedFiles(entry: LockEntry): Fingerprints {
  return { ...entry.formerOutputs, ...entry.outputs };
}

// An undeclared stage is prunable, and so is a declared one whose entry
// records a file that none of its outputs is or holds, or one that is held. By
// name.
function prunableStages(
  lock: ReadonlyMap<string, LockEntry>,
  declared: ReadonlyMap<string, DeclaredStage>,
  held: HeldPaths,
): PrunableStage[] {
  return [...lock]
    .map(([name, entry]): PrunableStage => {
      const stage = declared.get(name);
      const recorded = Object.entries(recordedFiles(entry)).sort(([a], [b]) =>
        a < b ? -1 : 1,
      );
      const files = new Map(
        recorded.filter(
          ([path]) => !stage?.outputs.some((output) => inside(path, output)),
        ),
      );
      const places = recorded.flatMap(([path]): Place[] => {
        const own = files.has(path) ? [path] : [];
        const heldAt = held.get(path) ?? [];
        return [...own, ...heldAt].map((at) => ({ recorded: path, path: at }));
      });
      return {
        name,
        policy: (stage ?? entry).removalPolicy,
        declared: stage !== undefined,
        files,
        places,
        left: new Set(),
      };
    })
    .filter(({ declared, places }) => !declared || places.length > 0)
    .sort((a, b) => (a.name < b.name ? -1 : 1));
}
