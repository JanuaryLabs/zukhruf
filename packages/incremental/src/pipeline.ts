import { stat } from 'node:fs/promises';
import { join, posix, resolve, win32 } from 'node:path';
import { Readable } from 'node:stream';

import { FileLock, isErrno } from '@zukhruf/fs';

import { CodeReader, codeIdentity } from './code-identity.ts';
import {
  definitionFingerprint,
  inputFingerprints,
  outputFingerprints,
} from './fingerprint.ts';
import { InvalidPipelineError } from './invalid-pipeline-error.ts';
import { type Lock, type LockEntry, readLock, writeLock } from './lock.ts';
import { MissingOutputError } from './missing-output-error.ts';
import { PipelineBusyError } from './pipeline-busy-error.ts';
import { Plan } from './plan.ts';
import { StageFailedError } from './stage-failed-error.ts';
import { type GraphEdge, type GraphNode, StageGraph } from './stage-graph.ts';
import type { Glob, RelativePath, Stage } from './stage.ts';
import {
  type Current,
  entryOf,
  holdsVersions,
  migrated,
  reasonsAgainst,
  stageIdentity,
} from './staleness.ts';
import type { PlanStep, Reason, RunEvent, Selection } from './status.ts';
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

export class Pipeline {
  readonly #graph: StageGraph;
  readonly #root: string;
  readonly #lock: RelativePath;
  readonly #ordered: readonly Linked[];
  readonly #names: readonly string[];

  /** Checks the list and builds the graph, with no I/O. Throws InvalidPipelineError. */
  constructor(options: {
    /** The folder that every path is relative to. */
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
    const checked = options.stages.map((stage) => checkPaths(stage, problems));
    problems.push(...outputProblems(checked));
    const linked = linkedStages(checked);
    problems.push(...selfReads(checked), ...cycles(linked));
    if (problems.length > 0) throw new InvalidPipelineError(problems);

    this.#ordered = sorted(linked);
    this.#graph = graphOf(checked, this.#ordered);
    this.#root = resolve(options.root);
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
      const reasons = await this.#reasons(ordered, lock, reader);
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
        throw new UnknownTargetError(target, this.#names);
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
   * so an upstream that wrote the same bytes cuts the run off there.
   */
  run(
    selection: Selection & { readonly signal?: AbortSignal } = {},
  ): AsyncIterable<RunEvent> {
    // Reads one event ahead, so a stage runs while the host handles its start.
    return Readable.from(this.#events(selection));
  }

  async *#events({
    targets,
    signal = new AbortController().signal,
  }: Selection & { readonly signal?: AbortSignal }): AsyncGenerator<RunEvent> {
    const roles = this.#roles(targets);
    const lockPath = join(this.#root, this.#lock);
    using fileLock = FileLock.open(`${lockPath}.lock`);
    if (!fileLock.tryLock()) throw new PipelineBusyError(`${this.#lock}.lock`);
    const lock = await readLock(lockPath, this.#lock);
    const reader = new CodeReader();
    const entries = await this.#entries(lock, reader);
    // A lock of format 1 is written in this format before any stage runs.
    if (lock.kind === 'versioned') await writeLock(lockPath, entries);
    const ran = new Set<Linked>();
    for (const ordered of this.#ordered) {
      if (roles.get(ordered) !== 'select') continue;
      signal.throwIfAborted();
      const { stage } = ordered;
      const current = await this.#current(ordered, reader);
      const entry = entries.get(stage.name);
      const [first, ...rest] =
        entry === undefined
          ? [missingEntry(lock)]
          : await reasonsAgainst(entry, current);
      if (first === undefined) {
        const cutoff = ordered.upstream.some((upstream) => ran.has(upstream));
        yield { type: cutoff ? 'cutoff' : 'skip', stage: stage.name };
        continue;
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
        await this.#checkOutputs(ordered.outputs);
      } catch (error) {
        // An abort ends the run with the signal's reason, during a stage as
        // between two stages, as Node's functions that take a signal do.
        signal.throwIfAborted();
        throw new StageFailedError(stage.name, { cause: error });
      }
      const outputs = await outputFingerprints(this.#root, ordered.outputs);
      entries.set(stage.name, await entryOf(entry, { ...current, outputs }));
      await writeLock(lockPath, entries);
      ran.add(ordered);
      yield { type: 'done', stage: stage.name };
    }
  }

  // Each declared output is there after the run: a file, or a folder.
  async #checkOutputs(outputs: readonly RelativePath[]): Promise<void> {
    for (const output of outputs)
      try {
        await stat(join(this.#root, output));
      } catch (error) {
        if (isErrno(error, 'ENOENT')) throw new MissingOutputError(output);
        throw error;
      }
  }

  // The entry of each declared stage that has one: a stage that the list no
  // longer declares has none after the next write. A package of lock format
  // 1 is migrated against the code of its stage now, also when the run does
  // not select the stage, so the lock it writes holds the hashes. A stage
  // whose code does not parse keeps its entry as it is: its run would fail,
  // and it does not fail a run that does not select it.
  async #entries(
    lock: Lock,
    reader: CodeReader,
  ): Promise<Map<string, LockEntry>> {
    const entries = new Map<string, LockEntry>();
    for (const { stage } of this.#ordered) {
      const entry = savedEntry(lock, stage);
      if (entry === undefined) continue;
      entries.set(
        stage.name,
        holdsVersions(entry)
          ? await this.#migrated(entry, stage, reader)
          : entry,
      );
    }
    return entries;
  }

  async #migrated(
    entry: LockEntry,
    stage: Stage,
    reader: CodeReader,
  ): Promise<LockEntry> {
    try {
      return migrated(
        entry,
        await codeIdentity(this.#root, reader, stage.code),
      );
    } catch (error) {
      if (error instanceof SyntaxError) return entry;
      throw error;
    }
  }

  // Every reason the stage is stale, in DVC's order, before the upstream.
  async #reasons(
    checked: Checked,
    lock: Lock,
    reader: CodeReader,
  ): Promise<Reason[]> {
    const entry = savedEntry(lock, checked.stage);
    if (entry === undefined) return [missingEntry(lock)];
    return reasonsAgainst(entry, await this.#current(checked, reader));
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

// The entry of the stage in the lock, or undefined when the lock has none.
function savedEntry(lock: Lock, { name }: Stage): LockEntry | undefined {
  if (lock.kind !== 'current' && lock.kind !== 'versioned') return undefined;
  return Object.hasOwn(lock.stages, name) ? lock.stages[name] : undefined;
}

// Why a stage has no entry to compare with: a lock of another format, or none.
function missingEntry(lock: Lock): Reason {
  return lock.kind === 'other-format'
    ? { kind: 'lock-format', found: lock.found }
    : { kind: 'never-run' };
}

// Why a declared path is not a path under the root, or undefined when it is.
function pathProblem(path: string): string | undefined {
  if (posix.isAbsolute(path) || win32.isAbsolute(path)) return 'is absolute';
  if (path.split(/[/\\]/).includes('..'))
    return 'goes outside the root through ".."';
  if (normalized(path) === '.') return 'is the root itself';
  return undefined;
}

function normalized(path: string): RelativePath {
  const result = posix.normalize(path);
  return result.length > 1 && result.endsWith('/')
    ? result.slice(0, -1)
    : result;
}

function duplicateNames(stages: readonly Stage[]): string[] {
  const counts = Map.groupBy(stages, (stage) => stage.name);
  return [...counts]
    .filter(([, named]) => named.length > 1)
    .map(([name, named]) => `${named.length} stages are named "${name}"`);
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

function inside(path: RelativePath, folder: RelativePath): boolean {
  return folder === '' || path === folder || path.startsWith(`${folder}/`);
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
