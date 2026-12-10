import type { SnapshotIndex, UnseenKey } from './snapshot-index.ts';
import {
  type SavedEntry,
  type SavedSnapshot,
  type SnapshotChanges,
  compareKeys,
  invalid,
  readEntry,
  readListed,
  sameEntry,
} from './snapshot-state.ts';

// The edits of the diff that runs, which finish makes the snapshot.
class Edits {
  readonly seen = new Set<string>();
  readonly put = new Map<string, SavedEntry>();
  readonly dropped = new Set<string>();
}

// A SnapshotIndex in memory: the snapshot in a Map, for a small snapshot and
// for tests. The constructor takes what a store saved, or nothing before the
// first scan.
export class MemorySnapshotIndex implements SnapshotIndex {
  readonly #snapshot = new Map<string, SavedEntry>();
  readonly #listed = new Set<string>();
  #edits = new Edits();

  constructor(saved?: SavedSnapshot) {
    if (saved === undefined) return;
    for (const [key, value] of saved.snapshot) {
      const entry = readEntry('snapshot', key, value);
      if (this.#snapshot.has(key)) throw invalid('snapshot', key);
      this.#snapshot.set(key, entry);
    }
    for (const [key, value] of saved.listed) {
      readListed(key, value);
      this.#listed.add(key);
    }
  }

  // A diff that did not finish leaves its edits here: they go.
  begin(): void {
    this.#edits = new Edits();
  }

  saved(key: string): SavedEntry | undefined {
    return this.#snapshot.get(key);
  }

  see(key: string): boolean {
    const { seen } = this.#edits;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }

  put(key: string, entry: SavedEntry): void {
    this.#edits.put.set(key, entry);
  }

  drop(key: string): void {
    this.#edits.dropped.add(key);
  }

  *unseen(): Generator<UnseenKey> {
    const { seen } = this.#edits;
    for (const key of [...this.#snapshot.keys()].sort(compareKeys)) {
      const saved = this.#snapshot.get(key);
      if (saved !== undefined && !seen.has(key))
        yield { key, saved, listed: this.#listed.has(key) };
    }
  }

  // Gives what the diff changed since its last state, and makes those edits
  // the snapshot. The diff goes on with the keys it listed.
  flush(): SnapshotChanges {
    return { snapshot: this.#apply(), listed: { put: [], remove: [] } };
  }

  // Gives what the diff changed since its last state, and makes its edits
  // the snapshot.
  finish(continues: boolean): SnapshotChanges {
    const { seen } = this.#edits;
    const changes = {
      snapshot: this.#apply(),
      listed: continues
        ? {
            put: [...seen.difference(this.#listed)].map(
              (key) => [key, true] as const,
            ),
            remove: [],
          }
        : { put: [], remove: [...this.#listed] },
    };
    if (continues) for (const key of seen) this.#listed.add(key);
    else this.#listed.clear();
    this.#edits = new Edits();
    return changes;
  }

  // Makes the entries put and the keys dropped since the last state the
  // snapshot, and gives what they changed in it.
  #apply(): SnapshotChanges['snapshot'] {
    const { put, dropped } = this.#edits;
    const changes = {
      put: [...put].filter(([key, entry]) => {
        const before = this.#snapshot.get(key);
        return before === undefined || !sameEntry(before, entry);
      }),
      remove: [...dropped].filter((key) => this.#snapshot.has(key)),
    };
    for (const key of dropped) this.#snapshot.delete(key);
    for (const [key, entry] of put) this.#snapshot.set(key, entry);
    put.clear();
    dropped.clear();
    return changes;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.#snapshot.clear();
    this.#listed.clear();
  }
}
