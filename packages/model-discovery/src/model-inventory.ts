import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';

import { ErrGroup, untilAborted } from '@zukhruf/async';

import { type Classified, classify, unreached } from './classify.ts';
import type {
  Discoverer,
  DiscoveryProblem,
  Part,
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

interface Located {
  readonly part: Part;
  readonly identity: string;
}

/** A stored finding with the parts that a stat reached, each identity once. */
interface Claim {
  readonly discoverer: Discoverer;
  readonly stored: Stored;
  readonly parts: readonly Located[];
}

interface Draft {
  readonly names: [Name, ...Name[]];
  readonly files: [ModelFile, ...ModelFile[]];
  readonly identities: Map<string, ModelFile>;
  readonly servedBy: Served[];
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
        parts: located(each.parts, locations),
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

    const drafts = new Map<string, Draft>();
    const byStored = new Map<Discoverer, Map<string, Draft>>();
    for (const claim of kept) {
      const files = claim.parts.flatMap(({ part, identity }) => {
        const result = classified.get(identity);
        const path = named.get(identity);
        return result?.kind === 'model' && path !== undefined
          ? [{ identity, file: modelFile(path, part.role, result) }]
          : [];
      });
      const key = files
        .filter(({ file }) => file.role === 'model')
        .map(({ identity }) => identity)
        .toSorted()
        .join('\n');
      const [first, ...rest] = files;
      // A stored finding with no model part left is not a model.
      if (key === '' || first === undefined) continue;
      const { source, id, claim: claimed } = claim.stored;
      const name: Name = { source, id, claim: claimed };
      let draft = drafts.get(key);
      if (draft === undefined) {
        draft = {
          names: [name],
          files: [first.file, ...rest.map(({ file }) => file)],
          identities: new Map(
            files.map(({ identity, file }) => [identity, file]),
          ),
          servedBy: [],
        };
        drafts.set(key, draft);
      } else {
        if (
          !draft.names.some((each) => each.source === source && each.id === id)
        ) {
          draft.names.push(name);
        }
        for (const { identity, file } of files) {
          if (draft.identities.has(identity)) continue;
          draft.identities.set(identity, file);
          draft.files.push(file);
        }
      }
      storedIn(byStored, claim).set(storedKey(claim.stored), draft);
    }

    const sorted = [...drafts.values()].toSorted((a, b) =>
      compare(a.names[0].id, b.names[0].id),
    );
    // A file that two models share runs in the first of them.
    const running = new Map<string, Draft>();
    for (const draft of sorted) {
      for (const [identity, file] of draft.identities) {
        if (file.role === 'model' && !running.has(identity)) {
          running.set(identity, draft);
        }
      }
    }

    const unattached: Served[] = [];
    for (const { discoverer, served } of found) {
      for (const each of served) {
        if (each.runs.kind === 'unknown') {
          unattached.push(each);
          continue;
        }
        let draft: Draft | undefined;
        if (each.runs.kind === 'stored') {
          draft = byStored.get(discoverer)?.get(storedKey(each.runs));
        } else if (each.runs.kind === 'folder') {
          draft = await holding(each.runs.path, sorted);
        } else {
          const location = await locate(each.runs.path);
          draft =
            location.kind === 'file'
              ? running.get(location.identity)
              : undefined;
        }
        if (draft === undefined) {
          problems.push({ kind: 'runs-unresolved', served: each });
        } else {
          draft.servedBy.push(each);
        }
      }
    }
    signal.throwIfAborted();

    return {
      models: sorted.map((draft): Model => ({
        names: draft.names,
        files: draft.files,
        bytes: draft.files.reduce((total, file) => total + file.bytes, 0),
        servedBy: draft.servedBy,
      })),
      unattached,
      problems,
    };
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

/**
 * The first model one of whose files lies in `folder`, by real paths and a
 * whole segment at a time, so `/a/b` holds `/a/b/c` and not `/a/bc`.
 */
async function holding(
  folder: string,
  drafts: readonly Draft[],
): Promise<Draft | undefined> {
  let real: string;
  try {
    real = await realpath(folder);
  } catch (error) {
    unreached(error, folder);
    return undefined;
  }
  return drafts.find((draft) =>
    draft.files.some(({ realPath }) => isInside(real, realPath)),
  );
}

/** Whether `path` lies below `folder`: its relative path stays down and is not `..`-led by a segment. */
function isInside(folder: string, path: string): boolean {
  const inside = relative(folder, path);
  return (
    inside !== '' &&
    inside !== '..' &&
    !inside.startsWith(`..${sep}`) &&
    !isAbsolute(inside)
  );
}

function located(
  parts: readonly Part[],
  locations: ReadonlyMap<string, Location>,
): Located[] {
  const seen = new Set<string>();
  const result: Located[] = [];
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

function storedIn(
  byStored: Map<Discoverer, Map<string, Draft>>,
  claim: Claim,
): Map<string, Draft> {
  const existing = byStored.get(claim.discoverer);
  if (existing !== undefined) return existing;
  const created = new Map<string, Draft>();
  byStored.set(claim.discoverer, created);
  return created;
}

/** By UTF-16 code units, so the order is the same on every machine. */
function compare(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}
