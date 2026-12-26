import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';

import { FileLock, isErrno } from '@zukhruf/fs';

import { CodeReader, codeIdentity } from './code-identity.ts';
import { absolutePath } from './disk-names.ts';
import { type EventStream, eventStream } from './event-stream.ts';
import {
  definitionFingerprint,
  inputFingerprints,
  outputFingerprints,
} from './fingerprint.ts';
import type { Found } from './found.ts';
import { isRemovalPolicy } from './guards.ts';
import { HeldFiles } from './held-files.ts';
import { InvalidPipelineError } from './invalid-pipeline-error.ts';
import { locate } from './location.ts';
import {
  type Fingerprints,
  type LockEntry,
  readLock,
  writeLock,
} from './lock.ts';
import { MissingOutputError } from './missing-output-error.ts';
import { inside, normalized, pathProblem } from './paths.ts';
import { PipelineBusyError } from './pipeline-busy-error.ts';
import { Plan } from './plan.ts';
import {
  type PruneEvent,
  type PruneFile,
  PrunePlan,
  type PruneSelection,
  type PruneStep,
} from './prune-plan.ts';
import { type DeclaredStage, Pruning, recordedFiles } from './pruning.ts';
import { StageFailedError } from './stage-failed-error.ts';
import { type GraphEdge, type GraphNode, StageGraph } from './stage-graph.ts';
import type { Glob, RelativePath, Stage } from './stage.ts';
import { StagesFailedError } from './stages-failed-error.ts';
import {
  type Current,
  entryOf,
  reasonsAgainst,
  stageIdentity,
} from './staleness.ts';
import type {
  FailurePolicy,
  KeepGoingEvent,
  PlanStep,
  Reason,
  RunEvent,
  RunOptions,
  Selection,
} from './status.ts';
import { UnknownTargetError } from './unknown-target-error.ts';

// An input as the order reads it: a path, or a glob with the folder that
// every file it matches is inside.
type Read =
  | { readonly kind: 'path'; readonly path: RelativePath }
  | { readonly kind: 'glob'; readonly glob: Glob; readonly base: RelativePath };

type Checked = {
  readonly stage: Stage;
  readonly reads: readonly Read[];
  readonly outputs: readonly RelativePath[];
};

// A stage with its place in the list, the stages whose outputs it reads, and
// the stages that read its outputs, both in the order of the list.
type Linked = Checked & {
  readonly place: number;
  readonly upstream: Linked[];
  readonly readers: Linked[];
};

// What a selection does with a stage: run it when it is stale, or show it.
type Role = 'select' | 'hold';

// What the stages of one run share, under each failure policy.
type Run = {
  readonly selected: readonly Linked[];
  readonly signal: AbortSignal;
  readonly lockPath: string;
  /** The entries of the lock. A stage that ran puts its new one in. */
  readonly entries: Map<string, LockEntry>;
  readonly reader: CodeReader;
  readonly ran: Set<Linked>;
};

export class Pipeline {
  readonly #graph: StageGraph;
  readonly #root: string;
  readonly #lock: RelativePath;
  readonly #ordered: readonly Linked[];
  readonly #names: readonly string[];

  /**
   * Checks the list and builds the graph. Opens no file and writes nothing.
   * Throws InvalidPipelineError, or DiskNameError for a root at or under a folder
   * on the working path whose name is not UTF-8.
   */
  constructor(options: {
    /**
     * The folder that every path is relative to. A relative root starts at the
     * working folder.
     */
    readonly root: string;
    /** The lock file; its file lock is `<lock>.lock`. */
    readonly lock: RelativePath;
    readonly stages: readonly Stage[];
  }) {
    const problems: string[] = [];
    const lockProblem = pathProblem(options.lock);
    if (lockProblem !== undefined)
      problems.push(`the lock "${options.lock}" ${lockProblem}`);

    problems.push(...duplicateNames(options.stages));
    problems.push(...options.stages.flatMap(policyProblems));
    const checked = options.stages.map((stage) => checkPaths(stage, problems));
    problems.push(...outputProblems(checked));
    const linked = linkedStages(checked);
    problems.push(...selfReads(checked), ...cycles(linked));
    if (problems.length > 0) throw new InvalidPipelineError(problems);

    this.#ordered = sorted(linked);
    this.#graph = graphOf(checked, this.#ordered);
    this.#root = absolutePath(options.root);
    this.#lock = normalized(options.lock);
    this.#names = options.stages.map((stage) => stage.name);
  }

  /** The stages in run order and the files between them. No I/O. */
  graph(): StageGraph {
    return this.#graph;
  }

  /** A dry run: reads the lock and the files, runs nothing, writes nothing. */
  async plan(selection: Selection = {}): Promise<Plan> {
    const roles = this.#roles(selection.targets);
    const lock = await readLock(join(this.#root, this.#lock), this.#lock);
    const reader = new CodeReader();
    const runs = new Set<Linked>();
    const steps: PlanStep[] = [];
    for (const ordered of this.#ordered) {
      const role = roles.get(ordered);
      if (role === undefined) continue;
      const entry = lock.get(ordered.stage.name);
      // A stage with no entry is not fingerprinted: nothing compares with it.
      const reasons: Reason[] =
        entry === undefined
          ? [{ kind: 'never-run' }]
          : await reasonsAgainst(entry, await this.#current(ordered, reader));
      for (const upstream of ordered.upstream)
        if (runs.has(upstream))
          reasons.push({ kind: 'upstream', stage: upstream.stage.name });
      const { stage } = ordered;
      const [first, ...rest] = reasons;
      if (role === 'hold' && stage.trigger === 'manual')
        steps.push({
          action: 'hold',
          stage: stage.name,
          trigger: stage.trigger,
          status:
            first === undefined
              ? { state: 'up-to-date' }
              : { state: 'stale', reasons: [first, ...rest] },
        });
      else if (first === undefined)
        steps.push({
          action: 'skip',
          stage: stage.name,
          trigger: stage.trigger,
        });
      else {
        runs.add(ordered);
        steps.push({
          action: 'run',
          stage: stage.name,
          trigger: stage.trigger,
          reasons: [first, ...rest],
        });
      }
    }
    return new Plan(steps);
  }

  // The stages that a selection selects or holds. No targets: every automatic
  // stage, and each manual one held. Targets: each target, and upstream of it
  // each automatic stage; a manual stage that is not a target is held, and its
  // upstream is not selected through it.
  #roles(targets: Selection['targets']): Map<Linked, Role> {
    const roles = new Map<Linked, Role>();
    if (targets === undefined) {
      for (const ordered of this.#ordered)
        roles.set(
          ordered,
          ordered.stage.trigger === 'automatic' ? 'select' : 'hold',
        );
      return roles;
    }
    const named = new Map(
      this.#ordered.map((ordered) => [ordered.stage.name, ordered]),
    );
    const walk: Linked[] = [];
    for (const target of targets) {
      const ordered = named.get(target);
      if (ordered === undefined)
        throw new UnknownTargetError(target, this.#names, 'declared');
      roles.set(ordered, 'select');
      walk.push(ordered);
    }
    for (const ordered of walk)
      for (const upstream of ordered.upstream) {
        if (roles.get(upstream) === 'select') continue;
        if (upstream.stage.trigger === 'manual') {
          roles.set(upstream, 'hold');
          continue;
        }
        roles.set(upstream, 'select');
        walk.push(upstream);
      }
    return roles;
  }

  /**
   * Takes the file lock, then runs the plan one stage at a time, and gives
   * its events. The status of each stage is computed again just before it,
   * so an upstream that wrote the same bytes cuts the run off there. Without
   * `failurePolicy`, the run stops at the first failed stage (ADR 0014).
   */
  run(
    options?: RunOptions & { readonly failurePolicy?: 'stop' },
  ): EventStream<RunEvent>;
  /**
   * With `keep-going`, the run goes past a failed stage, and ends with one
   * `StagesFailedError` when a stage failed (ADR 0014).
   */
  run(
    options: RunOptions & { readonly failurePolicy: FailurePolicy },
  ): EventStream<KeepGoingEvent>;
  run({
    targets,
    signal = new AbortController().signal,
    failurePolicy,
  }: RunOptions & {
    readonly failurePolicy?: FailurePolicy;
  } = {}): EventStream<KeepGoingEvent> {
    return eventStream(
      failurePolicy === 'keep-going'
        ? this.#events(targets, signal, (run) => this.#keepGoing(run))
        : this.#events(targets, signal, (run) => this.#stopAtFailure(run)),
      // Reads one event ahead, so a stage runs while the host handles its start.
      { signal, highWaterMark: 1 },
    );
  }

  // Returns the failure of a stage that ends the run. An error that it throws
  // is the signal's reason or one of the package's own work (ADR 0014).
  async *#events<Event, Failure>(
    targets: Selection['targets'],
    signal: AbortSignal,
    eventsOf: (run: Run) => AsyncGenerator<Event, Failure>,
  ): AsyncGenerator<Event, Failure> {
    const roles = this.#roles(targets);
    const lockPath = join(this.#root, this.#lock);
    using fileLock = FileLock.open(`${lockPath}.lock`);
    if (!fileLock.tryLock()) throw new PipelineBusyError(`${this.#lock}.lock`);
    const entries = await readLock(lockPath, this.#lock);
    if (this.#recordPolicies(entries)) await writeLock(lockPath, entries);
    return yield* eventsOf({
      selected: this.#ordered.filter((each) => roles.get(each) === 'select'),
      signal,
      lockPath,
      entries,
      reader: new CodeReader(),
      ran: new Set(),
    });
  }

  async *#stopAtFailure(
    run: Run,
  ): AsyncGenerator<RunEvent, StageFailedError | undefined> {
    for (const ordered of run.selected) {
      run.signal.throwIfAborted();
      const failure = yield* this.#stage(ordered, run);
      if (failure !== undefined) return failure;
    }
    return undefined;
  }

  async *#keepGoing(
    run: Run,
  ): AsyncGenerator<KeepGoingEvent, StagesFailedError | undefined> {
    // Each failure in run order, with the failed stage and each stage that did
    // not start because of it.
    const failures = new Map<StageFailedError, Set<Linked>>();
    for (const ordered of run.selected) {
      run.signal.throwIfAborted();
      const [first, ...rest] = [...failures].filter(([, stopped]) =>
        ordered.upstream.some((upstream) => stopped.has(upstream)),
      );
      if (first !== undefined) {
        for (const [, stopped] of [first, ...rest]) stopped.add(ordered);
        yield {
          type: 'upstream-failed',
          stage: ordered.stage.name,
          failed: [first[0].stage, ...rest.map(([{ stage }]) => stage)],
        };
        continue;
      }
      const failure = yield* this.#stage(ordered, run);
      if (failure === undefined) continue;
      failures.set(failure, new Set([ordered]));
      yield { type: 'failed', stage: ordered.stage.name, error: failure };
    }
    const [first, ...rest] = failures.keys();
    if (first === undefined) return undefined;
    run.signal.throwIfAborted();
    return new StagesFailedError([first, ...rest]);
  }

  // Runs one stage when it is stale. Gives its events and returns its failure:
  // the failure policy says what the run does next.
  async *#stage(
    ordered: Linked,
    { signal, lockPath, entries, reader, ran }: Run,
  ): AsyncGenerator<RunEvent, StageFailedError | undefined> {
    const { stage } = ordered;
    const current = await this.#current(ordered, reader);
    const entry = entries.get(stage.name);
    const [first, ...rest]: Reason[] =
      entry === undefined
        ? [{ kind: 'never-run' }]
        : await reasonsAgainst(entry, current);
    if (first === undefined) {
      const cutoff = ordered.upstream.some((upstream) => ran.has(upstream));
      yield { type: cutoff ? 'cutoff' : 'skip', stage: stage.name };
      return undefined;
    }
    yield { type: 'start', stage: stage.name, reasons: [first, ...rest] };
    try {
      await stage.run({
        signal,
        inputs: [...current.inputs.keys()].map((path) =>
          join(this.#root, path),
        ),
        identity: stageIdentity(current),
      });
    } catch (error) {
      // An abort ends the run with the signal's reason, during a stage as
      // between two stages, as Node's functions that take a signal do.
      signal.throwIfAborted();
      return new StageFailedError(stage.name, { cause: error });
    }
    const missing = await this.#missingOutput(ordered.outputs);
    if (missing !== undefined) {
      signal.throwIfAborted();
      return new StageFailedError(stage.name, { cause: missing });
    }
    const outputs = await outputFingerprints(this.#root, ordered.outputs);
    entries.set(
      stage.name,
      await entryOf(
        entry,
        { ...current, outputs },
        {
          removalPolicy: stage.removalPolicy,
          formerOutputs: await this.#formerOutputs(entry, outputs),
        },
      ),
    );
    await writeLock(lockPath, entries);
    ran.add(ordered);
    yield { type: 'done', stage: stage.name };
    return undefined;
  }

  // Each declared output is there after the run: a file, or a folder. Gives
  // the error of the first one that is not.
  async #missingOutput(
    outputs: readonly RelativePath[],
  ): Promise<MissingOutputError | undefined> {
    for (const output of outputs) {
      const stats = await stat(join(this.#root, output), {
        throwIfNoEntry: false,
      });
      if (stats === undefined) return new MissingOutputError(output);
    }
    return undefined;
  }

  // Puts the policy of each declared stage in its entry, also of a stage that
  // the run does not select, and says whether one differed. The entries of
  // undeclared stages stay: only a prune drops one (ADR 0013).
  #recordPolicies(entries: Map<string, LockEntry>): boolean {
    let changed = false;
    for (const { stage } of this.#ordered) {
      const entry = entries.get(stage.name);
      if (entry === undefined || entry.removalPolicy === stage.removalPolicy)
        continue;
      entries.set(stage.name, { ...entry, removalPolicy: stage.removalPolicy });
      changed = true;
    }
    return changed;
  }

  // The files that earlier runs of the stage recorded, that this run does not
  // list, and that are still on the disk, each as it was recorded. One that a
  // killed or failed prune holds is on the disk, and only its record leads
  // there. The stage has run, so a folder that cannot be read ends nothing: the
  // record stays.
  async #formerOutputs(
    entry: LockEntry | undefined,
    outputs: ReadonlyMap<RelativePath, string>,
  ): Promise<Fingerprints> {
    const files = new HeldFiles(this.#root);
    const mayBeThere = async (path: RelativePath) => {
      try {
        return (
          (await locate(join(this.#root, path))) !== undefined ||
          (await files.of(path)).length > 0
        );
      } catch (error) {
        // `locate` answers for a path that it cannot follow, so this is a
        // folder that refuses its listing.
        if (isErrno(error, 'EACCES') || isErrno(error, 'EPERM')) return true;
        throw error;
      }
    };
    const former: [RelativePath, string][] = [];
    for (const [path, fingerprint] of Object.entries({
      ...entry?.formerOutputs,
      ...entry?.outputs,
    }))
      if (!outputs.has(path) && (await mayBeThere(path)))
        former.push([path, fingerprint]);
    return Object.fromEntries(former);
  }

  /** Lists what a prune would do. Reads the lock and the files, writes nothing. */
  async planPrune(selection: PruneSelection = {}): Promise<PrunePlan> {
    return new PrunePlan(await this.#steps(selection.targets, undefined));
  }

  // Decides every file of a prune, and deletes none. A signal that aborts ends
  // it before the next file, and before the uses are read for the first one. The
  // caller throws the reason.
  async #steps(
    targets: PruneSelection['targets'],
    signal: AbortSignal | undefined,
  ): Promise<PruneStep[]> {
    const pruning = await this.#pruning(targets);
    const steps: PruneStep[] = [];
    for (const stage of pruning.stages) {
      if (signal?.aborted) return steps;
      if (stage.policy === 'delete') {
        const files: PruneFile[] = [];
        for await (const file of pruning.files(stage, () =>
          Promise.resolve(true),
        )) {
          if (signal?.aborted) return steps;
          files.push(file);
        }
        const entry = pruning.settle(stage);
        steps.push({ stage: stage.name, entry, policy: 'delete', files });
      } else {
        const retained = await pruning.retained(stage);
        const entry = pruning.settle(stage);
        steps.push({ stage: stage.name, entry, policy: 'retain', retained });
      }
    }
    return steps;
  }

  /**
   * Takes the file lock and decides every file from the disk, so an error that
   * leaves one undecided ends the prune before it deletes any. Then it decides
   * each file again, deletes those that no stage declares any more under each
   * stage's removal policy, and gives the events. An error that first appears
   * at this second look ends the prune after the files before it are gone. The
   * lock is written after each stage, so a prune that stops leaves the records
   * of the stage it was at, and the next one completes it.
   */
  prune(
    selection: PruneSelection & { readonly signal?: AbortSignal } = {},
  ): EventStream<PruneEvent> {
    // A generator learns that its stream is destroyed only at its next `yield`,
    // which comes after a deletion. The signal tells it before.
    const destroyed = new AbortController();
    const signal =
      selection.signal === undefined
        ? destroyed.signal
        : AbortSignal.any([selection.signal, destroyed.signal]);
    return eventStream(this.#pruneEvents(selection.targets, signal), {
      signal,
      // Reads no event ahead: a host that stops at a file has lost none after it.
      highWaterMark: 0,
      destroy(error, callback) {
        destroyed.abort();
        callback(error);
      },
    });
  }

  async *#pruneEvents(
    targets: PruneSelection['targets'],
    signal: AbortSignal,
  ): AsyncGenerator<PruneEvent, undefined> {
    const lockPath = join(this.#root, this.#lock);
    using fileLock = FileLock.open(`${lockPath}.lock`);
    if (!fileLock.tryLock()) throw new PipelineBusyError(`${this.#lock}.lock`);
    // An error that leaves a file undecided comes here, with each file still
    // there.
    await this.#steps(targets, signal);
    const pruning = await this.#pruning(targets);
    const remove = (found: Found) => {
      signal.throwIfAborted();
      return found.remove();
    };
    for (const stage of pruning.stages) {
      signal.throwIfAborted();
      if (stage.policy === 'delete')
        for await (const file of pruning.files(stage, remove)) {
          // A deleted file always gets its event, also when the host's signal
          // aborts during the deletion. A destroyed stream gives none.
          if (file.action === 'leave') signal.throwIfAborted();
          yield { type: 'file', stage: stage.name, file };
        }
      else if ((await pruning.retained(stage)).length > 0)
        yield { type: 'retain', stage: stage.name };
      const before = pruning.entries.get(stage.name);
      const entry = pruning.settle(stage);
      if (pruning.entries.get(stage.name) !== before)
        await writeLock(lockPath, pruning.entries);
      if (entry === 'forget') yield { type: 'forget', stage: stage.name };
    }
    return undefined;
  }

  async #pruning(targets: PruneSelection['targets']): Promise<Pruning> {
    const lock = await readLock(join(this.#root, this.#lock), this.#lock);
    return new Pruning({
      root: this.#root,
      lock,
      held: await new HeldFiles(this.#root).ofEach(
        lock.values().flatMap((entry) => Object.keys(recordedFiles(entry))),
      ),
      declared: new Map(
        this.#ordered.map(
          ({ stage, reads, outputs }): [string, DeclaredStage] => [
            stage.name,
            {
              removalPolicy: stage.removalPolicy,
              outputs,
              inputPaths: reads.flatMap((read) =>
                read.kind === 'path' ? [read.path] : [],
              ),
              code: stage.code
                .filter(({ protocol }) => protocol === 'file:')
                .map((module) => fileURLToPath(module)),
            },
          ],
        ),
      ),
      targets,
    });
  }

  // What the stage uses now: the inputs before its run.
  async #current(
    { stage, reads, outputs }: Checked,
    reader: CodeReader,
  ): Promise<Current> {
    return {
      definition: definitionFingerprint(stage.definition),
      code: await codeIdentity(this.#root, reader, stage.code),
      inputs: await inputFingerprints(
        this.#root,
        reads.map((read) => (read.kind === 'path' ? read.path : read.glob)),
      ),
      outputs: await outputFingerprints(this.#root, outputs),
    };
  }
}

function duplicateNames(stages: readonly Stage[]): string[] {
  const counts = Map.groupBy(stages, (stage) => stage.name);
  return [...counts]
    .filter(([, named]) => named.length > 1)
    .map(([name, named]) => `${named.length} stages are named "${name}"`);
}

// The type allows only the two policies, but a stage can come from code that
// was built without types, and a lock with another policy cannot be read back.
function policyProblems(stage: {
  readonly name: string;
  readonly removalPolicy: unknown;
}): string[] {
  return isRemovalPolicy(stage.removalPolicy)
    ? []
    : [
        `the removal policy of "${stage.name}" is ${inspect(stage.removalPolicy)}, not "delete" or "retain"`,
      ];
}

function checkPaths(stage: Stage, problems: string[]): Checked {
  const valid = (kind: string, path: string): boolean => {
    const problem = pathProblem(path);
    if (problem === undefined) return true;
    problems.push(`the ${kind} "${path}" of "${stage.name}" ${problem}`);
    return false;
  };
  const reads = stage.inputs.flatMap((input): Read[] => {
    if (typeof input === 'string')
      return valid('input', input)
        ? [{ kind: 'path', path: normalized(input) }]
        : [];
    if (!valid('input', input.glob)) return [];
    const glob = normalized(input.glob);
    return [
      {
        kind: 'glob',
        glob: input.exclude === undefined ? { glob } : { ...input, glob },
        base: literalBase(glob),
      },
    ];
  });
  const outputs = stage.outputs
    .filter((output) => valid('output', output))
    .map(normalized);
  return { stage, reads, outputs };
}

// The leading folders of a glob that hold no pattern character. Every path
// that the glob matches is inside them; '' is the root.
function literalBase(glob: string): RelativePath {
  const segments = glob.split('/');
  const literal = segments
    .slice(0, -1)
    .findIndex((segment) => /[*?[\]{}()!+@\\]/.test(segment));
  return segments
    .slice(0, literal === -1 ? segments.length - 1 : literal)
    .join('/');
}

function overlap(a: RelativePath, b: RelativePath): boolean {
  return inside(a, b) || inside(b, a);
}

// A path input reads an output when one is the other or inside it. A glob
// reads an output inside its literal base, which holds each path it matches,
// or an output folder that holds its base.
function readsFrom(read: Read, output: RelativePath): boolean {
  return overlap(read.kind === 'path' ? read.path : read.base, output);
}

function outputProblems(checked: readonly Checked[]): string[] {
  const outputs = checked.flatMap(({ stage, outputs }) =>
    outputs.map((path) => ({ stage: stage.name, path })),
  );
  return outputs.flatMap((a, index) =>
    outputs.slice(index + 1).flatMap((b) => {
      if (a.path === b.path)
        return a.stage === b.stage
          ? [`"${a.stage}" declares the output "${a.path}" twice`]
          : [`"${a.stage}" and "${b.stage}" both write "${a.path}"`];
      if (inside(b.path, a.path))
        return [
          `the output "${b.path}" of "${b.stage}" is inside the output "${a.path}" of "${a.stage}"`,
        ];
      if (inside(a.path, b.path))
        return [
          `the output "${a.path}" of "${a.stage}" is inside the output "${b.path}" of "${b.stage}"`,
        ];
      return [];
    }),
  );
}

// Links each stage to the stages that read a file it writes.
function linkedStages(checked: readonly Checked[]): Linked[] {
  const linked = checked.map((stage, place): Linked => ({
    ...stage,
    place,
    upstream: [],
    readers: [],
  }));
  for (const writer of linked)
    for (const reader of linked)
      if (
        reader.reads.some((read) =>
          writer.outputs.some((output) => readsFrom(read, output)),
        )
      ) {
        writer.readers.push(reader);
        reader.upstream.push(writer);
      }
  return linked;
}

function selfReads(checked: readonly Checked[]): string[] {
  return checked.flatMap(({ stage, reads, outputs }) =>
    reads.flatMap((read) =>
      outputs
        .filter((output) => readsFrom(read, output))
        .map(
          (output) =>
            `"${stage.name}" reads ${read.kind === 'path' ? `"${read.path}"` : `the glob "${read.glob.glob}"`}, which overlaps its own output "${output}"`,
        ),
    ),
  );
}

// Each strongly connected component of more than one stage holds a cycle
// (Tarjan's algorithm). A stage's edge to itself is a self read.
function cycles(linked: readonly Linked[]): string[] {
  const indices = new Map<Linked, number>();
  const stack: Linked[] = [];
  const onStack = new Set<Linked>();
  const components: { start: Linked; members: ReadonlySet<Linked> }[] = [];
  // Gives the low link of the stage.
  const connect = (stage: Linked): number => {
    const index = indices.size;
    let lowLink = index;
    indices.set(stage, index);
    stack.push(stage);
    onStack.add(stage);
    for (const next of stage.readers) {
      const seen = indices.get(next);
      if (seen === undefined) lowLink = Math.min(lowLink, connect(next));
      else if (onStack.has(next)) lowLink = Math.min(lowLink, seen);
    }
    if (lowLink !== index) return lowLink;
    const members = new Set(stack.splice(stack.lastIndexOf(stage)));
    let start = stage;
    for (const member of members) {
      onStack.delete(member);
      if (member.place < start.place) start = member;
    }
    if (members.size > 1) components.push({ start, members });
    return lowLink;
  };
  for (const stage of linked) if (!indices.has(stage)) connect(stage);
  return components
    .sort((a, b) => a.start.place - b.start.place)
    .map(
      ({ start, members }) =>
        `a cycle: ${cycleThrough(start, members)
          .map(({ stage }) => `"${stage.name}"`)
          .join(' -> ')}`,
    );
}

// The shortest cycle through a stage of a component, as a path that starts
// and ends at it.
function cycleThrough(
  start: Linked,
  members: ReadonlySet<Linked>,
): readonly Linked[] {
  const seen = new Set([start]);
  const paths = [{ end: start, path: [start] }];
  for (const { end, path } of paths)
    for (const next of end.readers) {
      if (next === start && end !== start) return [...path, start];
      if (!members.has(next) || seen.has(next)) continue;
      seen.add(next);
      paths.push({ end: next, path: [...path, next] });
    }
  throw new Error('a strongly connected component holds a cycle');
}

// A topological order. Of the stages whose upstream is in the order, the one
// declared first is next, so stages with no file between them keep the order
// of the list.
function sorted(linked: readonly Linked[]): Linked[] {
  const order = new Set<Linked>();
  const next = () =>
    linked.find(
      (stage) =>
        !order.has(stage) && stage.upstream.every((from) => order.has(from)),
    );
  for (let stage = next(); stage !== undefined; stage = next())
    order.add(stage);
  return [...order];
}

function graphOf(
  checked: readonly Checked[],
  order: readonly Checked[],
): StageGraph {
  const stageNodes = order.map(({ stage, reads, outputs }) => {
    const node: GraphNode = {
      kind: 'stage',
      name: stage.name,
      trigger: stage.trigger,
    };
    return { node, reads, outputs };
  });
  const files = new Map<string, GraphNode>();
  const fileNode = (key: string, path: RelativePath | Glob): GraphNode => {
    const known = files.get(key);
    if (known !== undefined) return known;
    const node: GraphNode = { kind: 'file', path };
    files.set(key, node);
    return node;
  };
  const outputNode = (path: RelativePath) => fileNode(`path:${path}`, path);
  const edges: GraphEdge[] = [];
  for (const { node, outputs } of stageNodes)
    for (const output of outputs)
      edges.push({ from: node, to: outputNode(output), role: 'writes' });
  for (const { node, reads } of stageNodes) {
    const sources = new Set<GraphNode>();
    for (const read of reads) {
      const written = checked.flatMap(({ outputs }) =>
        outputs.filter((output) => readsFrom(read, output)),
      );
      if (written.length > 0)
        for (const output of written) sources.add(outputNode(output));
      else
        sources.add(
          read.kind === 'path'
            ? fileNode(`path:${read.path}`, read.path)
            : fileNode(`glob:${JSON.stringify(read.glob)}`, read.glob),
        );
    }
    for (const source of sources)
      edges.push({ from: source, to: node, role: 'reads' });
  }
  return new StageGraph(
    [...stageNodes.map(({ node }) => node), ...files.values()],
    edges,
  );
}
