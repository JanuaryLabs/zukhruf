import { readlink, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { isMissingFileError } from '@zukhruf/fs';

import { isFile } from './fingerprint.ts';
import { type Found, find } from './found.ts';
import { type Location, contains, entryAt, locate } from './location.ts';
import type { Fingerprints, LockEntry } from './lock.ts';
import { inside } from './paths.ts';
import type { PruneFile, PruneSelection, PruneStep } from './prune-plan.ts';
import type { RelativePath, RemovalPolicy } from './stage.ts';
import { UnknownTargetError } from './unknown-target-error.ts';

/** What a prune reads of a stage of the pipeline's list. */
export type DeclaredStage = {
  readonly removalPolicy: RemovalPolicy;
  readonly outputs: readonly RelativePath[];
  /** The inputs that are paths. A glob is no use of a file (ADR 0013). */
  readonly inputPaths: readonly RelativePath[];
  /** The entry modules that are files, as absolute paths. */
  readonly code: readonly string[];
};

/** A stage whose lock entry records files that it no longer declares. */
type PrunableStage = {
  readonly name: string;
  readonly policy: RemovalPolicy;
  readonly declared: boolean;
  /** Those files, each with its recorded fingerprint. */
  readonly files: ReadonlyMap<RelativePath, string>;
};

// A path that a stage which stays needs, and where it leads. An output can be
// a folder, whose files the stage writes too.
type Use = {
  readonly by: string;
  readonly kind: 'output' | 'file';
  readonly path: string;
};
type LocatedUse = Use & { readonly target: string };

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
  // The names of the stages whose records are being pruned.
  readonly #pruned: ReadonlySet<string>;
  readonly #entries: Map<string, LockEntry>;
  // What the stages that stay use. A prune changes none of it, and the file
  // lock keeps each run away, so the first need reads it once.
  #uses: readonly LocatedUse[] | undefined;
  // The real path of each file whose fate was `delete`, with its fingerprint. A
  // plan deletes nothing, and must not list the file again under another name.
  // A prune no longer finds the bytes that a link to the file leads to.
  readonly #deleted = new Map<string, string>();

  constructor(options: {
    readonly root: string;
    readonly lock: ReadonlyMap<string, LockEntry>;
    readonly declared: ReadonlyMap<string, DeclaredStage>;
    readonly targets: PruneSelection['targets'];
  }) {
    const { root, lock, declared, targets } = options;
    const prunable = prunableStages(lock, declared);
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
    this.#pruned = new Set(
      this.stages
        .filter(({ policy }) => policy === 'delete')
        .map(({ name }) => name),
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
    for (const path of [...stage.files.keys()].sort()) {
      let fate = await this.#settleFile(stage, path, remove);
      // Something changed the path after it was read: the disk decides again.
      if (fate === 'changed')
        fate = await this.#settleFile(stage, path, remove);
      if (fate === 'changed') yield { action: 'leave', path, why: 'modified' };
      else if (fate !== undefined) yield fate;
    }
  }

  // Paths are compared as the disk resolves them, never as text: a symbolic
  // link gives a file a second name, or puts it outside the root. Undefined
  // when there is no file to list.
  async #settleFile(
    stage: PrunableStage,
    path: RelativePath,
    remove: (found: Found) => Promise<boolean>,
  ): Promise<PruneFile | 'changed' | undefined> {
    const location = await locate(join(this.#root, path));
    if (location === undefined) return undefined;
    const { entry, target } = location;
    if (this.#deleted.has(entry)) return undefined;
    await using found = await find(entry, (link) => this.#deletedTarget(link));
    if (found === undefined) return undefined;
    const root = await realpath(this.#root);
    if (!contains(root, entry) || !contains(root, target))
      return { action: 'leave', path, why: 'outside' };
    const by = await this.#userOf(location);
    if (by !== undefined) return { action: 'leave', path, why: 'used', by };
    const { fingerprint } = found;
    if (fingerprint === undefined)
      return { action: 'leave', path, why: 'modified' };
    // The first pruned stage whose record has these bytes deletes the file.
    const owner = this.stages.find(
      ({ policy, files }) =>
        policy === 'delete' && files.get(path) === fingerprint,
    );
    if (owner === undefined) return { action: 'leave', path, why: 'modified' };
    if (owner !== stage) return undefined;
    if (!(await remove(found))) return 'changed';
    this.#deleted.set(entry, fingerprint);
    return { action: 'delete', path };
  }

  // The fingerprint of the file that a dangling link led to, when that file is
  // one that this prune deleted. A link can lead there through others.
  async #deletedTarget(link: string): Promise<string | undefined> {
    let entry = link;
    try {
      for (;;) {
        entry = await entryAt(resolve(dirname(entry), await readlink(entry)));
        const fingerprint = this.#deleted.get(entry);
        if (fingerprint !== undefined) return fingerprint;
      }
    } catch (error) {
      if (isMissingFileError(error)) return undefined;
      throw error;
    }
  }

  /** The files of a `retain` stage that are on the disk. */
  async retained(stage: PrunableStage): Promise<RelativePath[]> {
    const paths: RelativePath[] = [];
    for (const path of [...stage.files.keys()].sort())
      if (await isFile(join(this.#root, path))) paths.push(path);
    return paths;
  }

  /**
   * Drops the records of a stage that are safe to forget, once its files are
   * decided: `left` holds those that stay on the disk. A file that stays is
   * safe when another entry has it as an output, and for a `retain` stage only
   * when that entry's stage is `retain` too: the strictest policy wins while
   * the file is there. An undeclared stage's entry goes as a whole; a declared
   * stage loses its former outputs one by one.
   */
  settle(
    stage: PrunableStage,
    left: ReadonlySet<RelativePath>,
  ): PruneStep['entry'] {
    const named = this.#targets?.includes(stage.name) ?? false;
    const entry = this.#entries.get(stage.name);
    if (entry === undefined || (stage.policy === 'retain' && !named))
      return 'keep';
    const safe = (path: RelativePath) =>
      !left.has(path) ||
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

  // The first stage by name that uses the file, whatever name leads to it.
  async #userOf({ entry, target }: Location): Promise<string | undefined> {
    this.#uses ??= await this.#locatedUses();
    return this.#uses
      .filter((use) =>
        use.kind === 'output'
          ? contains(use.target, entry) || contains(use.target, target)
          : use.target === target,
      )
      .map(({ by }) => by)
      .sort()[0];
  }

  async #locatedUses(): Promise<readonly LocatedUse[]> {
    const uses: LocatedUse[] = [];
    for (const use of this.#stayingUses()) {
      const location = await locate(resolve(this.#root, use.path));
      if (location !== undefined)
        uses.push({ ...use, target: location.target });
    }
    return uses;
  }

  // What each declared stage declares, and what the lock records of the
  // stages that stay. The lock holds the files that a glob matched and not the
  // glob, so an input of an undeclared stage counts whatever matched it, and
  // one of a declared stage counts only when it declares the path. The modules
  // of a declared stage count also while its dropped outputs are pruned.
  *#stayingUses(): Generator<Use> {
    for (const [by, { outputs, inputPaths, code }] of this.#declared) {
      for (const path of outputs) yield { by, kind: 'output', path };
      for (const path of [...inputPaths, ...code])
        yield { by, kind: 'file', path };
    }
    for (const [by, entry] of this.#lock) {
      const declared = this.#declared.has(by);
      const pruned = this.#pruned.has(by);
      const used: Fingerprints[] = [];
      if (declared || !pruned) used.push(entry.modules);
      if (!pruned) used.push(entry.outputs, entry.formerOutputs);
      if (!declared && !pruned) used.push(entry.inputs);
      for (const files of used)
        for (const path of Object.keys(files)) yield { by, kind: 'file', path };
    }
  }
}

function recordsOutput(entry: LockEntry, path: RelativePath): boolean {
  return (
    Object.hasOwn(entry.outputs, path) ||
    Object.hasOwn(entry.formerOutputs, path)
  );
}

// An undeclared stage is prunable, and so is a declared one whose entry
// records a file that none of its outputs is or holds. By name.
function prunableStages(
  lock: ReadonlyMap<string, LockEntry>,
  declared: ReadonlyMap<string, DeclaredStage>,
): PrunableStage[] {
  return [...lock]
    .flatMap(([name, entry]): PrunableStage[] => {
      const recorded = Object.entries({
        ...entry.formerOutputs,
        ...entry.outputs,
      });
      const stage = declared.get(name);
      if (stage === undefined)
        return [
          {
            name,
            policy: entry.removalPolicy,
            declared: false,
            files: new Map(recorded),
          },
        ];
      const dropped = recorded.filter(
        ([path]) => !stage.outputs.some((output) => inside(path, output)),
      );
      if (dropped.length === 0) return [];
      return [
        {
          name,
          policy: stage.removalPolicy,
          declared: true,
          files: new Map(dropped),
        },
      ];
    })
    .sort((a, b) => (a.name < b.name ? -1 : 1));
}
