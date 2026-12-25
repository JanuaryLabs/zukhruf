import { realpath, stat } from 'node:fs/promises';

import { ErrGroup, untilAborted } from '@zukhruf/async';
import { containsPath } from '@zukhruf/fs';

import { type Classified, classify, unreached } from './classify.ts';
import type {
  Discoverer,
  DiscoveryProblem,
  Part,
  Runs,
  Served,
  Stored,
} from './finding.ts';
import type {
  Inventory,
  Model,
  ModelFile,
  Name,
  Problem,
} from './inventory.ts';

/** The most stats and header reads at once. */
const reads = 16;

interface Found {
  readonly discoverer: Discoverer;
  readonly stored: Stored[];
  readonly served: Served[];
  readonly problems: DiscoveryProblem[];
}

/** Where a stat of a path led: a file identity `(dev, ino)` as one key, or no file. */
type Location =
  | { readonly kind: 'file'; readonly identity: string }
  | Extract<Classified, { kind: 'gone' | 'problem' }>;

interface IdentifiedPart {
  readonly part: Part;
  readonly identity: string;
}

interface IdentifiedFile {
  readonly file: ModelFile;
  readonly identity: string;
}

/** A stored finding with the parts that a stat reached, each identity once. */
interface Claim {
  readonly discoverer: Discoverer;
  readonly stored: Stored;
  readonly parts: readonly IdentifiedPart[];
}

/** A claim with the files of its parts that are of a model format. */
interface ClassifiedClaim {
  readonly discoverer: Discoverer;
  readonly stored: Stored;
  readonly files: readonly IdentifiedFile[];
}

/** One set of model files, with what each claim of it and each server says. */
class MergedModel {
  readonly #names: [Name, ...Name[]];
  readonly #files: [IdentifiedFile, ...IdentifiedFile[]];
  readonly #servedBy: Served[] = [];

  constructor(
    name: Name,
    files: readonly [IdentifiedFile, ...IdentifiedFile[]],
  ) {
    this.#names = [name];
    this.#files = [...files];
  }

  get id(): string {
    return this.#names[0].id;
  }

  /** Adds what another claim of the same model files says. */
  merge(name: Name, files: readonly IdentifiedFile[]): void {
    if (
      !this.#names.some(
        (each) => each.source === name.source && each.id === name.id,
      )
    ) {
      this.#names.push(name);
    }
    for (const each of files) {
      if (this.#files.some(({ identity }) => identity === each.identity))
        continue;
      this.#files.push(each);
    }
  }

  serve(served: Served): void {
    this.#servedBy.push(served);
  }

  runsFrom(identity: string): boolean {
    return this.#files.some(
      (each) => each.file.role === 'model' && each.identity === identity,
    );
  }

  /**
   * Whether one of its files lies in the folder of the real path `folder`, a
   * whole segment at a time, so `/a/b` holds `/a/b/c` and not `/a/bc`. A
   * model whose own path is `folder` does not lie in it.
   */
  liesIn(folder: string): boolean {
    return this.#files.some(
      ({ file: { realPath } }) =>
        realPath !== folder && containsPath(folder, realPath),
    );
  }

  model(): Model {
    const [first, ...rest] = this.#files;
    return {
      names: this.#names,
      files: [first.file, ...rest.map(({ file }) => file)],
      bytes: this.#files.reduce((total, { file }) => total + file.bytes, 0),
      servedBy: this.#servedBy,
    };
  }
}

/** The models that claims name, sorted by the id of their first name. */
class MergedModels {
  readonly #sorted: readonly MergedModel[];
  readonly #byStored = new Map<Discoverer, Map<string, MergedModel>>();

  /** Takes the claims in the order that names and files keep. */
  constructor(claims: readonly ClassifiedClaim[]) {
    const byFiles = new Map<string, MergedModel>();
    for (const { discoverer, stored, files } of claims) {
      const key = files
        .filter(({ file }) => file.role === 'model')
        .map(({ identity }) => identity)
        .toSorted()
        .join('\n');
      const [first, ...rest] = files;
      // A stored finding with no model part left is not a model.
      if (key === '' || first === undefined) continue;
      const { source, id, claim } = stored;
      const name: Name = { source, id, claim };
      let model = byFiles.get(key);
      if (model === undefined) {
        model = new MergedModel(name, [first, ...rest]);
        byFiles.set(key, model);
      } else {
        model.merge(name, files);
      }
      let own = this.#byStored.get(discoverer);
      if (own === undefined) {
        own = new Map();
        this.#byStored.set(discoverer, own);
      }
      own.set(storedKey(stored), model);
    }
    this.#sorted = [...byFiles.values()].toSorted((a, b) =>
      compare(a.id, b.id),
    );
  }

  /**
   * The model that a server of `discoverer` runs. A file or a folder that two
   * models share runs in the first of them.
   */
  async running(
    runs: Exclude<Runs, { kind: 'unknown' }>,
    discoverer: Discoverer,
  ): Promise<MergedModel | undefined> {
    switch (runs.kind) {
      case 'stored':
        return this.#byStored.get(discoverer)?.get(storedKey(runs));
      case 'folder': {
        let folder: string;
        try {
          folder = await realpath(runs.path);
        } catch (error) {
          unreached(error, runs.path);
          return undefined;
        }
        return this.#sorted.find((each) => each.liesIn(folder));
      }
      case 'file': {
        const location = await locate(runs.path);
        return location.kind === 'file'
          ? this.#sorted.find((each) => each.runsFrom(location.identity))
          : undefined;
      }
    }
  }

  models(): Model[] {
    return this.#sorted.map((each) => each.model());
  }
}

/** Merges the findings of the discoverers into one inventory. */
export class ModelInventory {
  readonly #discoverers: readonly Discoverer[];

  constructor(discoverers: readonly Discoverer[]) {
    this.#discoverers = discoverers;
  }

  /**
   * Rejects with the signal's reason, or with the first error a discoverer
   * throws. An abort settles it at once: a stat or a read that does not
   * return, as on a hung network mount, is left behind.
   */
  list(signal: AbortSignal): Promise<Inventory> {
    return untilAborted(this.#inventory(signal), signal);
  }

  async #inventory(signal: AbortSignal): Promise<Inventory> {
    const found = await ErrGroup.map(
      this.#discoverers,
      { limit: Infinity, signal },
      collect,
    );
    const problems: Problem[] = found.flatMap((each) => each.problems);

    const paths = new Set(
      found.flatMap((each) =>
        each.stored.flatMap((stored) => stored.parts.map((part) => part.path)),
      ),
    );
    const locations = new Map(
      await ErrGroup.map(paths, { limit: reads, signal }, async (path) => {
        const location = await locate(path);
        return [path, location] as const;
      }),
    );
    for (const location of locations.values()) {
      if (location.kind === 'problem') problems.push(location.problem);
    }

    const claims = found.flatMap(({ discoverer, stored }) =>
      stored.map((each): Claim => ({
        discoverer,
        stored: each,
        parts: identified(each.parts, locations),
      })),
    );
    // In the canonical order, so the order of the discoverers changes neither
    // the order of a model's names nor the path of its files.
    const kept = withoutOwnedLooseParts(claims)
      .filter((claim) => claim.parts.some(({ part }) => part.role === 'model'))
      .toSorted(canonically);

    // Each identity goes by the path that the first claim gives it.
    const named = new Map<string, string>();
    for (const claim of kept) {
      for (const { part, identity } of claim.parts) {
        if (!named.has(identity)) named.set(identity, part.path);
      }
    }
    const classified = new Map(
      await ErrGroup.map(
        named,
        { limit: reads, signal },
        async ([identity, path]) => {
          const result = await classify(path);
          return [identity, result] as const;
        },
      ),
    );
    for (const result of classified.values()) {
      if (result.kind === 'problem') problems.push(result.problem);
    }

    const merged = new MergedModels(
      kept.map(({ discoverer, stored, parts }) => ({
        discoverer,
        stored,
        files: parts.flatMap(({ part, identity }) => {
          const result = classified.get(identity);
          const path = named.get(identity);
          return result?.kind === 'model' && path !== undefined
            ? [{ identity, file: modelFile(path, part.role, result) }]
            : [];
        }),
      })),
    );

    const unattached: Served[] = [];
    for (const { discoverer, served } of found) {
      for (const each of served) {
        if (each.runs.kind === 'unknown') {
          unattached.push(each);
          continue;
        }
        const model = await merged.running(each.runs, discoverer);
        if (model === undefined) {
          problems.push({ kind: 'runs-unresolved', served: each });
        } else {
          model.serve(each);
        }
      }
    }
    signal.throwIfAborted();

    return { models: merged.models(), unattached, problems };
  }
}

async function collect(
  discoverer: Discoverer,
  signal: AbortSignal,
): Promise<Found> {
  const found: Found = { discoverer, stored: [], served: [], problems: [] };
  for await (const finding of discoverer.discover(signal)) {
    signal.throwIfAborted();
    if (finding.kind === 'stored') found.stored.push(finding);
    else if (finding.kind === 'served') found.served.push(finding);
    else found.problems.push(finding);
  }
  return found;
}

/** One bigint stat, which follows links: its `(dev, ino)` is the file's identity. */
async function locate(path: string): Promise<Location> {
  try {
    const { dev, ino } = await stat(path, { bigint: true });
    return { kind: 'file', identity: `${dev}:${ino}` };
  } catch (error) {
    return unreached(error, path);
  }
}

function identified(
  parts: readonly Part[],
  locations: ReadonlyMap<string, Location>,
): IdentifiedPart[] {
  const seen = new Set<string>();
  const result: IdentifiedPart[] = [];
  for (const part of parts) {
    const location = locations.get(part.path);
    if (location?.kind !== 'file' || seen.has(location.identity)) continue;
    seen.add(location.identity);
    result.push({ part, identity: location.identity });
  }
  return result;
}

/** A loose part whose file an owner also names leaves its loose claim. */
function withoutOwnedLooseParts(claims: readonly Claim[]): Claim[] {
  const owned = new Set(
    claims
      .filter((claim) => claim.stored.claim === 'owner')
      .flatMap((claim) => claim.parts.map(({ identity }) => identity)),
  );
  return claims.map((claim) =>
    claim.stored.claim === 'owner'
      ? claim
      : {
          ...claim,
          parts: claim.parts.filter(({ identity }) => !owned.has(identity)),
        },
  );
}

/** Owner claims first, then by source, then by id. */
function canonically(a: Claim, b: Claim): number {
  // No key for the claim: the owner filter leaves no file that an owner and a
  // loose claim share, so a model's names are all owner or all loose.
  return (
    compare(a.stored.source, b.stored.source) ||
    compare(a.stored.id, b.stored.id)
  );
}

function modelFile(
  path: string,
  role: Part['role'],
  classified: Extract<Classified, { kind: 'model' }>,
): ModelFile {
  return { path, realPath: classified.realPath, role, ...classified.content };
}

function storedKey({ source, id }: { source: string; id: string }): string {
  return JSON.stringify([source, id]);
}

/** By UTF-16 code units, so the order is the same on every machine. */
function compare(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}
