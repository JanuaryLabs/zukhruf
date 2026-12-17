import type {
  DeletionPolicy,
  KeyValue,
  VanishedRecord,
  Verdict,
} from './deletion-policy.ts';
import { fingerprintOf } from './fingerprint.ts';
import type {
  GroupedSnapshotIndex,
  SnapshotIndex,
  UnseenKey,
} from './snapshot-index.ts';
import {
  type GroupedSnapshotChanges,
  type SavedEntry,
  type SnapshotChanges,
  expiryIn,
  fingerprintIn,
  keyOf,
  keyValuesOf,
  sameEntry,
  sorted,
} from './snapshot-state.ts';
import { isTimestamp } from './timestamp.ts';

export type SnapshotDifferentialOptions<Data> = {
  // Names the snapshot in errors.
  readonly name: string;
  readonly primaryKey: readonly string[];
  // A record's primary key values, in primaryKey order.
  readonly key: (record: Data) => readonly KeyValue[];
  // The field holding the timestamp at which the upstream drops a record,
  // kept with its key for the policy to read.
  readonly expiresBy?: string | undefined;
  readonly policy: DeletionPolicy;
  // A record's fingerprint, when the caller knows a better one, such as one
  // hash for each field so that an update can name what changed. The default
  // is the SHA-256 of the record's canonical form.
  readonly fingerprint?: (record: Data) => string;
};

// The records one input produced (a file, a message), keyed by that input,
// with a fingerprint the source computes without reading the input.
export type SnapshotGroup<Data> = {
  readonly key: string;
  // null when the source cannot vouch for the input: it is always read.
  readonly fingerprint: string | null;
  records(): AsyncIterable<Data> | Iterable<Data>;
};

// A group the scan lists without reading, because the source vouches that
// its input did not change. It keeps its saved fingerprint and records.
export type KeptGroup = {
  readonly key: string;
  readonly kept: true;
};

// A group whose input the source could not read in this scan, such as a page
// that answered 503 or a file it could not open. It keeps what the snapshot
// has of it, so its keys neither vanish nor expire until a scan reads it,
// apart from a record that another group of the scan gives, which moved; a
// group the snapshot does not have keeps nothing.
export type FailedGroup = {
  readonly key: string;
  readonly failed: true;
};

export type SnapshotChange<Data, State> =
  | { readonly type: 'insert'; readonly record: Data }
  | {
      readonly type: 'update';
      readonly record: Data;
      // The fingerprint that the snapshot saved for the record's key.
      readonly savedFingerprint: string;
    }
  | {
      readonly type: 'delete';
      readonly key: Readonly<Record<string, KeyValue>>;
    }
  // A state: the snapshot changes since the state before it. A flush comes
  // after every stateEvery changes and leaves the diff open; the finish ends
  // the diff, as its last change, also when the diff is a part that
  // continues the scan.
  | { readonly type: 'flush'; readonly state: State }
  | { readonly type: 'finish'; readonly state: State };

// A vanished key as the policy judges it.
type Vanished = {
  readonly key: string;
  readonly saved: SavedEntry;
  readonly group: VanishedRecord['group'];
};

// A snapshot differential (Labio and Garcia-Molina, VLDB 1996): change data
// capture for an upstream with no change log. It compares one complete scan
// with the snapshot that an index holds, and yields an insert for each record
// whose key the snapshot does not have, an update for each record whose key
// it has with another fingerprint, a delete for each key the policy judges
// deleted, and what changed in the snapshot last, in a finish. The index
// becomes the new snapshot for its next diff. An empty scan judges every key,
// so a failed read must throw, never yield nothing.
export class SnapshotDifferential<Data extends Record<string, unknown>> {
  readonly name: string;
  readonly primaryKey: readonly string[];
  readonly expiresBy: string | undefined;
  readonly policy: DeletionPolicy;
  readonly #key: (record: Data) => readonly KeyValue[];
  readonly #fingerprint: (record: Data) => string;

  constructor({
    name,
    primaryKey,
    key,
    expiresBy,
    policy,
    fingerprint = (record) => fingerprintOf(name, record),
  }: SnapshotDifferentialOptions<Data>) {
    this.name = name;
    this.primaryKey = primaryKey;
    this.#key = key;
    this.#fingerprint = fingerprint;
    this.expiresBy = expiresBy;
    this.policy = policy;
  }

  // rereads names the lookback window: a scan the next one repeats only in
  // part, such as days an upstream may still restate. Only records the next
  // scan reads again stay in the snapshot; one left out is never deleted.
  // continues makes this call one part of a scan that later calls go on
  // with, for an upstream that cannot list everything at once: the part
  // judges no vanished key and keeps every key, and the part that ends the
  // scan judges every saved key that no part listed. stateEvery yields a
  // flush after every stateEvery inserts and updates, with the entries of
  // the records before it, so that no commit holds more; the vanished keys
  // are judged once, after the scan, and the finish has them.
  async *diff(
    records: AsyncIterable<Data> | Iterable<Data>,
    index: SnapshotIndex,
    {
      rereads,
      continues = false,
      stateEvery,
    }: {
      readonly rereads?: (record: Data) => boolean;
      readonly continues?: boolean;
      readonly stateEvery?: number;
    } = {},
  ): AsyncGenerator<SnapshotChange<Data, SnapshotChanges>> {
    this.#checkStateEvery(stateEvery);
    // The inserts and updates since the last state.
    let changes = 0;
    index.begin();
    for await (const record of records) {
      const key = this.#claim(index, record);
      const fingerprint = this.#fingerprintOf(record, key);
      const before = index.saved(key);
      if (rereads?.(record) ?? true) {
        // A key the diff does not put keeps its entry, so an unchanged
        // record writes nothing.
        const entry = this.#entry(record, fingerprint);
        if (before === undefined || !sameEntry(before, entry))
          index.put(key, entry);
      } else index.drop(key);
      if (before === undefined) yield { type: 'insert', record };
      else if (fingerprintIn(before) !== fingerprint)
        yield {
          type: 'update',
          record,
          savedFingerprint: fingerprintIn(before),
        };
      else continue;
      if (++changes === stateEvery) {
        changes = 0;
        yield { type: 'flush', state: index.flush() };
      }
    }
    // A part that continues the scan keeps every key it did not list, and
    // the last part keeps each key an earlier part listed.
    if (!continues)
      yield* this.#judge(unlisted(index.unseen()), (key, _saved, verdict) => {
        if (verdict !== 'unknown') index.drop(key);
      });
    yield { type: 'finish', state: index.finish(continues) };
  }

  // diff for a scan whose records come from inputs the source fingerprints
  // cheaply. A group whose fingerprint matches the last committed scan, a
  // kept group and a failed group keep their records without reading them;
  // every other group is read and diffed record by record. Vanished keys are
  // judged over the complete scan. continues makes this call one part of a
  // scan in parts, as for diff. The state change gives what changed in each
  // collection of the snapshot, so a store saves only the entries that
  // changed. stateEvery yields a flush as for diff, after the group that
  // brings the changes since the last state to stateEvery, so no group is
  // split between two states.
  async *diffGroups(
    groups:
      | AsyncIterable<SnapshotGroup<Data> | KeptGroup | FailedGroup>
      | Iterable<SnapshotGroup<Data> | KeptGroup | FailedGroup>,
    index: GroupedSnapshotIndex,
    {
      continues = false,
      stateEvery,
    }: { readonly continues?: boolean; readonly stateEvery?: number } = {},
  ): AsyncGenerator<SnapshotChange<Data, GroupedSnapshotChanges>> {
    this.#checkStateEvery(stateEvery);
    // The inserts and updates since the last state.
    let changes = 0;
    index.begin();
    for await (const group of groups) {
      this.#checkGroup(group);
      if (!index.list(group.key, 'failed' in group))
        throw new TypeError(
          `Snapshot ${this.name} returned group ${group.key} twice in one scan`,
        );
      if ('failed' in group) continue;
      const before = index.group(group.key);
      if (
        'kept' in group ||
        (group.fingerprint !== null &&
          before?.fingerprint === group.fingerprint)
      ) {
        if (before === undefined)
          throw new TypeError(
            `Snapshot ${this.name} kept group ${group.key}, which its snapshot does not have`,
          );
        for (const [key] of before.records()) this.#claimKey(index, key);
        continue;
      }
      const records = new Map<string, SavedEntry>();
      for await (const record of group.records()) {
        const key = this.#claim(index, record);
        const fingerprint = this.#fingerprintOf(record, key);
        records.set(key, this.#entry(record, fingerprint));
        const before = index.saved(key);
        if (before === undefined) yield { type: 'insert', record };
        else if (fingerprintIn(before) !== fingerprint)
          yield {
            type: 'update',
            record,
            savedFingerprint: fingerprintIn(before),
          };
        else continue;
        changes++;
      }
      index.put(group.key, {
        fingerprint: group.fingerprint,
        snapshot: sorted(records),
      });
      if (changes >= (stateEvery ?? Infinity)) {
        changes = 0;
        // The state leaves the snapshot whole: each group that a record moved
        // out of loses it, and a key that no group holds any more waits.
        moveRecords(index);
        waitVanished(index);
        yield { type: 'flush', state: index.flush() };
      }
    }
    // A group this call did not read keeps what the scan saw of it while the
    // scan goes on, when an earlier part listed it, or when this call failed
    // to read it.
    if (!continues)
      for (const { key, listed, failed } of index.unread())
        if (!listed && !failed) index.drop(key);
    // A record that moved into a group this call read leaves the group it was
    // in.
    moveRecords(index);
    if (continues)
      // A key no group holds any more, such as one that vanished from a
      // group this part read again, waits for the last part's judgment.
      waitVanished(index);
    else
      yield* this.#judge(
        Iterator.from(index.vanished()).map(({ key, saved, holder }) => ({
          key,
          saved,
          group: holder,
        })),
        (key, saved, verdict) => {
          if (verdict === 'unknown') index.wait(key, { saved });
        },
      );
    yield { type: 'finish', state: index.finish(continues) };
  }

  // stateEvery counts changes: a number that is not a positive integer, such
  // as 0 or 1.5, would yield no state before the end.
  #checkStateEvery(stateEvery: number | undefined): void {
    if (
      stateEvery !== undefined &&
      !(Number.isSafeInteger(stateEvery) && stateEvery > 0)
    )
      throw new TypeError(
        `Snapshot ${this.name} takes stateEvery as a positive integer, not ${stateEvery}`,
      );
  }

  // Asks the policy about each vanished key, and tells settle its verdict. A
  // deleted one yields a delete.
  *#judge(
    vanished: Iterable<Vanished>,
    settle: (key: string, saved: SavedEntry, verdict: Verdict) => void,
  ): Generator<SnapshotChange<Data, never>> {
    for (const { key, saved, group } of vanished) {
      const expiresBy = expiryIn(saved);
      const record: VanishedRecord = {
        key: this.#keyObject(key),
        ...(expiresBy === null ? {} : { expiresBy }),
        ...(group === undefined ? {} : { group }),
      };
      const verdict = this.policy.vanished(record);
      settle(key, saved, verdict);
      if (verdict === 'deleted') yield { type: 'delete', key: record.key };
    }
  }

  // A SQLite index saves its text in UTF-8, where a lone surrogate becomes
  // U+FFFD: two group keys would then be one, and a fingerprint would never
  // match the one it saved. Both strategies refuse such text, so they agree.
  #checkGroup(group: SnapshotGroup<Data> | KeptGroup | FailedGroup): void {
    if (!group.key.isWellFormed())
      throw new TypeError(
        `Snapshot ${this.name} returned group ${JSON.stringify(group.key)}, whose key is not well-formed Unicode`,
      );
    if (!('fingerprint' in group) || group.fingerprint === null) return;
    // A source in JavaScript can send a value past the type, such as a Date.
    if (typeof group.fingerprint !== 'string')
      throw new TypeError(
        `Snapshot ${this.name} returned group ${group.key} with a fingerprint that is not a string`,
      );
    if (!group.fingerprint.isWellFormed())
      throw new TypeError(
        `Snapshot ${this.name} returned group ${group.key} with a fingerprint that is not well-formed Unicode`,
      );
  }

  #fingerprintOf(record: Data, key: string): string {
    const fingerprint = this.#fingerprint(record);
    if (!fingerprint.isWellFormed())
      throw new TypeError(
        `Snapshot ${this.name} gave ${this.#keyText(key)} a fingerprint that is not well-formed Unicode`,
      );
    return fingerprint;
  }

  #claim(index: SnapshotIndex | GroupedSnapshotIndex, record: Data): string {
    const key = keyOf(this.#key(record));
    this.#claimKey(index, key);
    return key;
  }

  #claimKey(index: SnapshotIndex | GroupedSnapshotIndex, key: string): void {
    if (!index.see(key))
      throw new TypeError(
        `Snapshot ${this.name} returned ${this.#keyText(key)} twice in one scan`,
      );
  }

  #entry(record: Data, fingerprint: string): SavedEntry {
    if (this.expiresBy === undefined) return fingerprint;
    const expiresBy = record[this.expiresBy];
    if (!isTimestamp(expiresBy))
      throw new TypeError(
        `Snapshot ${this.name} records must carry ${this.expiresBy} as a timestamp to expire`,
      );
    return [fingerprint, expiresBy];
  }

  // A key as its primary key fields, from the JSON of its values.
  #keyObject(key: string): Record<string, KeyValue> {
    const values = keyValuesOf(key);
    return Object.fromEntries(
      this.primaryKey.map((field, index) => {
        const value = values[index];
        if (value === undefined)
          throw new TypeError(
            `Snapshot key ${key} does not match ${this.name}'s primary key`,
          );
        return [field, value];
      }),
    );
  }

  // A key as people read it: each field with its value, a string as it is
  // and bytes in hex.
  #keyText(key: string): string {
    return Object.entries(this.#keyObject(key))
      .map(([field, value]) => `${field} ${valueText(value)}`)
      .join(', ');
  }
}

// Puts each group that a record moved out of, into a group this diff read,
// without that record.
function moveRecords(index: GroupedSnapshotIndex): void {
  for (const { key, fingerprint, rest } of index.movedFrom())
    index.put(key, { fingerprint, snapshot: sorted(new Map(rest)) });
}

// Makes each key that no group holds any more wait in no group with the
// group that held it, for the judgment after the scan.
function waitVanished(index: GroupedSnapshotIndex): void {
  for (const { key, saved, holder } of index.vanished())
    index.wait(
      key,
      holder === undefined ? { saved } : { saved, holder: holder.key },
    );
}

// The unseen keys that no earlier part of the open scan listed: the vanished
// keys of an ungrouped scan, which name no group.
function* unlisted(unseen: Iterable<UnseenKey>): Generator<Vanished> {
  for (const { key, saved, listed } of unseen)
    if (!listed) yield { key, saved, group: undefined };
}

function valueText(value: KeyValue): string {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return `bytes ${value.toHex()}`;
  if (typeof value === 'bigint') return String(value);
  return JSON.stringify(value);
}
