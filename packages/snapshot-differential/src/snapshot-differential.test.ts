import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import type { SQLOutputValue } from 'node:sqlite';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command, ExitError } from '@zukhruf/process';
import { open } from '@zukhruf/sqlite-open';

import {
  ClosedWorld,
  Coverage,
  DeletionPolicy,
  type GroupedSnapshotChanges,
  type GroupedSnapshotIndex,
  type KeyedChanges,
  MemoryGroupedSnapshotIndex,
  MemorySnapshotIndex,
  Retention,
  type SavedGroupedSnapshot,
  type SavedSnapshot,
  type SnapshotChange,
  type SnapshotChanges,
  SnapshotDifferential,
  type SnapshotGroup,
  type SnapshotIndex,
  type VanishedRecord,
  type Verdict,
} from './index.ts';
import { SqliteGroupedSnapshotIndex, SqliteSnapshotIndex } from './sqlite.ts';

type Item = { readonly id: string; readonly value: string };

function items(
  policy: DeletionPolicy,
  expiresBy?: string,
): SnapshotDifferential<Item> {
  return new SnapshotDifferential<Item>({
    name: 'items',
    primaryKey: ['id'],
    key: (record) => [record.id],
    expiresBy,
    policy,
  });
}

// Each strategy of the snapshot index, made from what a store saved, or empty
// before the first scan.
const strategies: readonly {
  readonly name: string;
  plain(saved?: SavedSnapshot): Promise<SnapshotIndex>;
  grouped(saved?: SavedGroupedSnapshot): Promise<GroupedSnapshotIndex>;
}[] = [
  {
    name: 'MemorySnapshotIndex',
    plain: async (saved) => new MemorySnapshotIndex(saved),
    grouped: async (saved) => new MemoryGroupedSnapshotIndex(saved),
  },
  {
    name: 'SqliteSnapshotIndex',
    plain: async (saved) => {
      await using made = new AsyncDisposableStack();
      const index = made.use(new SqliteSnapshotIndex());
      if (saved !== undefined) await index.fill(saved);
      made.move();
      return index;
    },
    grouped: async (saved) => {
      await using made = new AsyncDisposableStack();
      const index = made.use(new SqliteGroupedSnapshotIndex());
      if (saved !== undefined) await index.fill(saved);
      made.move();
      return index;
    },
  },
];

// What one diff changed in one collection, read in full before the next diff
// of its index.
type ReadChanges<Value> = {
  readonly put: Map<string, Value>;
  readonly remove: Set<string>;
};

function read<Value>({ put, remove }: KeyedChanges<Value>): ReadChanges<Value> {
  return { put: new Map(put), remove: new Set(remove) };
}

// A store that saves each entry of the snapshot changes under its key, as
// JSON, as a caller of the differential does.
type PlainStore = {
  readonly snapshot: Map<string, unknown>;
  readonly listed: Map<string, unknown>;
};
type GroupedStore = {
  readonly groups: Map<string, unknown>;
  readonly unknown: Map<string, unknown>;
  readonly listed: Map<string, unknown>;
};

function plainStore(): PlainStore {
  return { snapshot: new Map(), listed: new Map() };
}

function groupedStore(): GroupedStore {
  return { groups: new Map(), unknown: new Map(), listed: new Map() };
}

function fold(
  saved: Map<string, unknown>,
  { put, remove }: ReadChanges<unknown>,
): void {
  for (const key of remove) saved.delete(key);
  for (const [key, value] of put)
    saved.set(key, JSON.parse(JSON.stringify(value)));
}

// The ids one diff inserted, updated and deleted, and the state it gave last.
async function collect<State>(
  diff: AsyncIterable<SnapshotChange<Item, State>>,
): Promise<{
  inserted: string[];
  updated: string[];
  deleted: string[];
  state: State;
}> {
  const inserted: string[] = [];
  const updated: string[] = [];
  const deleted: string[] = [];
  const states: State[] = [];
  for await (const change of diff)
    if (change.type === 'insert') inserted.push(change.record.id);
    else if (change.type === 'update') updated.push(change.record.id);
    else if (change.type === 'delete') deleted.push(String(change.key.id));
    else states.push(change.state);
  assert.equal(states.length, 1, 'one state, last');
  const [state] = states;
  if (state === undefined) throw new Error('the diff gave no state');
  return { inserted, updated, deleted, state };
}

// collect for diff, with the snapshot changes read, and saved in the store
// when the test keeps one.
async function changes(
  diff: AsyncIterable<SnapshotChange<Item, SnapshotChanges>>,
  store?: PlainStore,
) {
  const { state, ...changed } = await collect(diff);
  const snapshot = read(state.snapshot);
  const listed = read(state.listed);
  if (store !== undefined) {
    fold(store.snapshot, snapshot);
    fold(store.listed, listed);
  }
  return { ...changed, state: { snapshot, listed } };
}

// collect for diffGroups, with the snapshot changes read, and saved in the
// store when the test keeps one.
async function groupChanges(
  diff: AsyncIterable<SnapshotChange<Item, GroupedSnapshotChanges>>,
  store?: GroupedStore,
) {
  const { state, ...changed } = await collect(diff);
  const groups = read(state.groups);
  const unknown = read(state.unknown);
  const listed = read(state.listed);
  if (store !== undefined) {
    fold(store.groups, groups);
    fold(store.unknown, unknown);
    fold(store.listed, listed);
  }
  return { ...changed, state: { groups, unknown, listed } };
}

// The keys that one diff put and removed in each collection.
function keysOf(changed: Record<string, ReadChanges<unknown>>) {
  return Object.fromEntries(
    Object.entries(changed).map(([collection, { put, remove }]) => [
      collection,
      { put: [...put.keys()].sort(), remove: [...remove].sort() },
    ]),
  );
}

// The entries of a store, as text to compare.
function entriesOf(store: Record<string, Map<string, unknown>>): string {
  return JSON.stringify(
    Object.entries(store).map(([collection, saved]) => [
      collection,
      [...saved].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ]),
  );
}

function copyOf(store: GroupedStore): GroupedStore {
  return {
    groups: new Map(store.groups),
    unknown: new Map(store.unknown),
    listed: new Map(store.listed),
  };
}

// The CPU time of a fill in key order and in random order, as a program prints it.
function isFillTimes(
  value: unknown,
): value is { readonly inOrder: number; readonly random: number } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'inOrder' in value &&
    'random' in value &&
    typeof value.inOrder === 'number' &&
    typeof value.random === 'number'
  );
}

// A group as a store saved it.
function storedGroup(saved: unknown): {
  readonly fingerprint: unknown;
  readonly snapshot: object;
} {
  if (
    typeof saved === 'object' &&
    saved !== null &&
    'fingerprint' in saved &&
    'snapshot' in saved &&
    typeof saved.snapshot === 'object' &&
    saved.snapshot !== null
  )
    return { fingerprint: saved.fingerprint, snapshot: saved.snapshot };
  throw new TypeError('not a saved group');
}

function group(
  key: string,
  fingerprint: string | null,
  records: readonly Item[],
): SnapshotGroup<Item> {
  return { key, fingerprint, records: () => records };
}

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a scan inserts the records whose keys the snapshot does not have and updates the changed ones, and an identical rescan yields nothing and saves nothing`, async () => {
    const policy = new ClosedWorld();
    await using index = await strategy.plain();

    const first = await changes(
      items(policy).diff(
        [
          { id: 'a', value: '1' },
          { id: 'b', value: '1' },
        ],
        index,
      ),
    );
    const changed = await changes(
      items(policy).diff(
        [
          { id: 'a', value: '1' },
          { id: 'b', value: '2' },
        ],
        index,
      ),
    );
    const again = await changes(
      items(policy).diff(
        [
          { id: 'b', value: '2' },
          { id: 'a', value: '1' },
        ],
        index,
      ),
    );

    assert.deepEqual([first.inserted, first.updated], [['a', 'b'], []]);
    assert.deepEqual([changed.inserted, changed.updated], [[], ['b']]);
    assert.deepEqual([...changed.state.snapshot.put.keys()], ['["b"]']);
    assert.deepEqual([again.inserted, again.updated], [[], []]);
    assert.deepEqual(keysOf(again.state), {
      snapshot: { put: [], remove: [] },
      listed: { put: [], remove: [] },
    });
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a rescan puts only the keys whose fingerprint or expiry changed, and a key it does not put keeps its entry`, async () => {
    // The fingerprint is the version, so a new until changes only the expiry.
    type Event = {
      readonly id: string;
      readonly version: string;
      readonly until: string;
    };
    const events = new SnapshotDifferential<Event>({
      name: 'events',
      primaryKey: ['id'],
      key: (record) => [record.id],
      fingerprint: (record) => record.version,
      expiresBy: 'until',
      policy: new ClosedWorld(),
    });
    const january = '2027-01-01T00:00:00.000Z';
    const february = '2027-02-01T00:00:00.000Z';
    const puts: string[] = [];
    await using index = await strategy.plain();
    const counted = new Proxy(index, {
      get(target, property): unknown {
        if (property === 'put')
          return (key: string, entry: Parameters<SnapshotIndex['put']>[1]) => {
            puts.push(key);
            target.put(key, entry);
          };
        const member: unknown = Reflect.get(target, property);
        return typeof member === 'function' ? member.bind(target) : member;
      },
    });
    const diff = async (scan: readonly Event[]) => {
      puts.length = 0;
      const changed = [];
      for await (const change of events.diff(scan, counted))
        if (change.type === 'insert' || change.type === 'update')
          changed.push(`${change.type} ${change.record.id}`);
      return { changed, puts: puts.toSorted() };
    };
    await diff([
      { id: 'a', version: '1', until: january },
      { id: 'b', version: '1', until: january },
      { id: 'c', version: '1', until: january },
    ]);

    const rescan = await diff([
      { id: 'a', version: '1', until: january },
      { id: 'b', version: '2', until: january },
      { id: 'c', version: '1', until: february },
    ]);
    const unchanged = await diff([
      { id: 'a', version: '1', until: january },
      { id: 'b', version: '2', until: january },
      { id: 'c', version: '1', until: february },
    ]);
    const kept = await diff([
      { id: 'a', version: '2', until: january },
      { id: 'b', version: '2', until: january },
      { id: 'c', version: '1', until: february },
    ]);

    assert.deepEqual(rescan, {
      changed: ['update b'],
      puts: ['["b"]', '["c"]'],
    });
    assert.deepEqual(unchanged, { changed: [], puts: [] });
    assert.deepEqual(kept, { changed: ['update a'], puts: ['["a"]'] });
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: under the closed-world assumption a key the scan does not list is deleted and leaves the snapshot`, async () => {
    const policy = new ClosedWorld();
    await using index = await strategy.plain();
    const store = plainStore();
    await changes(
      items(policy).diff(
        [
          { id: 'a', value: '1' },
          { id: 'b', value: '1' },
        ],
        index,
      ),
      store,
    );

    const second = await changes(
      items(policy).diff([{ id: 'a', value: '1' }], index),
      store,
    );
    const third = await changes(
      items(policy).diff([{ id: 'a', value: '1' }], index),
      store,
    );

    assert.deepEqual(second.deleted, ['b']);
    assert.deepEqual(third.deleted, []);
    assert.deepEqual([...store.snapshot.keys()], ['["a"]']);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: under retention a key that vanished before the horizon expired and one after it was deleted`, async () => {
    type Seen = Item & { readonly seenAt: string };
    const seen = (policy: DeletionPolicy) =>
      new SnapshotDifferential<Seen>({
        name: 'seen',
        primaryKey: ['id'],
        key: (record) => [record.id],
        expiresBy: 'seenAt',
        policy,
      });
    await using index = await strategy.plain();
    const first = await collect(
      seen(new ClosedWorld()).diff(
        [
          { id: 'old', value: '1', seenAt: '2026-01-01T00:00:00.000Z' },
          { id: 'early', value: '1', seenAt: '2026-01-31T23:59:59.999Z' },
          { id: 'edge', value: '1', seenAt: '2026-02-01T00:00:00.000Z' },
          { id: 'recent', value: '1', seenAt: '2026-03-01T00:00:00.000Z' },
        ],
        index,
      ),
    );
    const saved = [...first.state.snapshot.put].map(([key]) => key);

    const second = await collect(
      seen(new Retention('2026-02-01T00:00:00.000Z')).diff([], index),
    );

    assert.deepEqual(second.deleted, ['edge', 'recent']);
    assert.deepEqual([...second.state.snapshot.remove].sort(), saved.sort());
    assert.throws(
      () => new Retention('yesterday'),
      /Retention horizon yesterday is not a timestamp/,
    );
    await using fresh = await strategy.plain();
    await assert.rejects(
      Array.fromAsync(
        seen(new ClosedWorld()).diff(
          [{ id: 'x', value: '1', seenAt: 'yesterday' }],
          fresh,
        ),
      ),
      /must carry seenAt as a timestamp to expire/,
    );
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: under coverage a key outside what the scan covers stays unknown until a scan covers it, and comes back unchanged without a write`, async () => {
    const outside = new Coverage(({ key }) => key.id !== 'b');
    const everything = new Coverage(() => true);
    await using index = await strategy.plain();
    const store = plainStore();
    await changes(
      items(everything).diff(
        [
          { id: 'a', value: '1' },
          { id: 'b', value: '1' },
          { id: 'c', value: '1' },
        ],
        index,
      ),
      store,
    );

    // b and c leave the scan; only c is where the scan covers.
    const evicted = await changes(
      items(outside).diff([{ id: 'a', value: '1' }], index),
      store,
    );
    const evictedKeys = [...store.snapshot.keys()].sort();
    await using branch = await strategy.plain(store);
    // b's range comes back without b: it was deleted meanwhile.
    const covered = await changes(
      items(everything).diff([{ id: 'a', value: '1' }], index),
    );
    // b's range comes back with b as it was.
    const returned = await changes(
      items(everything).diff(
        [
          { id: 'a', value: '1' },
          { id: 'b', value: '1' },
        ],
        branch,
      ),
    );

    assert.deepEqual(evicted.deleted, ['c']);
    assert.deepEqual(evictedKeys, ['["a"]', '["b"]']);
    assert.deepEqual(covered.deleted, ['b']);
    assert.deepEqual(keysOf(covered.state).snapshot, {
      put: [],
      remove: ['["b"]'],
    });
    assert.deepEqual([returned.inserted, returned.updated], [[], []]);
    assert.deepEqual(returned.deleted, []);
    assert.deepEqual(keysOf(returned.state).snapshot, { put: [], remove: [] });
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a record outside the lookback window leaves the snapshot and is never deleted`, async () => {
    const policy = new ClosedWorld();
    const window = { rereads: (record: Item) => record.value >= '2' };
    await using index = await strategy.plain();
    const store = plainStore();
    await changes(
      items(policy).diff(
        [
          { id: 'settled', value: '1' },
          { id: 'restated', value: '2' },
        ],
        index,
        window,
      ),
      store,
    );
    const firstKeys = [...store.snapshot.keys()];

    const second = await changes(
      items(policy).diff([{ id: 'restated', value: '2' }], index, window),
      store,
    );

    assert.deepEqual(firstKeys, ['["restated"]']);
    assert.deepEqual([second.inserted, second.updated], [[], []]);
    assert.deepEqual(second.deleted, []);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a part that continues a scan judges no vanished key, so a record the scan has not reached yet keeps its key`, async () => {
    const policy = new ClosedWorld();
    await using index = await strategy.plain();
    const store = plainStore();
    await changes(
      items(policy).diff(
        [
          { id: 'a', value: '1' },
          { id: 'b', value: '1' },
          { id: 'c', value: '1' },
        ],
        index,
      ),
      store,
    );

    const part = await changes(
      items(policy).diff([{ id: 'a', value: '1' }], index, {
        continues: true,
      }),
      store,
    );

    assert.deepEqual(part.deleted, []);
    assert.deepEqual([...store.snapshot.keys()].sort(), [
      '["a"]',
      '["b"]',
      '["c"]',
    ]);
    assert.deepEqual([...store.listed.keys()], ['["a"]']);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: the part that ends a scan deletes only the keys that no part listed`, async () => {
    const policy = new ClosedWorld();
    await using index = await strategy.plain();
    const store = plainStore();
    await changes(
      items(policy).diff(
        [
          { id: 'a', value: '1' },
          { id: 'b', value: '1' },
          { id: 'c', value: '1' },
        ],
        index,
      ),
      store,
    );
    const loaded = new Map(store.snapshot);
    await changes(
      items(policy).diff([{ id: 'a', value: '1' }], index, {
        continues: true,
      }),
      store,
    );

    const last = await changes(
      items(policy).diff([{ id: 'b', value: '1' }], index),
      store,
    );

    assert.deepEqual(last.deleted, ['c']);
    assert.deepEqual(Object.fromEntries(store.snapshot), {
      '["a"]': loaded.get('["a"]'),
      '["b"]': loaded.get('["b"]'),
    });
    assert.equal(store.listed.size, 0);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a changed record updates in the part that lists it, before its scan ends`, async () => {
    const policy = new ClosedWorld();
    await using index = await strategy.plain();
    await changes(
      items(policy).diff(
        [
          { id: 'a', value: '1' },
          { id: 'b', value: '1' },
        ],
        index,
      ),
    );

    const part = await changes(
      items(policy).diff([{ id: 'a', value: '2' }], index, {
        continues: true,
      }),
    );
    const last = await changes(
      items(policy).diff([{ id: 'b', value: '1' }], index),
    );

    assert.deepEqual([part.inserted, part.updated], [[], ['a']]);
    assert.deepEqual([last.inserted, last.updated], [[], []]);
    assert.deepEqual(last.deleted, []);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: two parts of one scan may list the same key, and one part may not list it twice`, async () => {
    const policy = new ClosedWorld();
    await using index = await strategy.plain();
    const store = plainStore();
    await changes(
      items(policy).diff([{ id: 'a', value: '1' }], index, { continues: true }),
      store,
    );
    await using branch = await strategy.plain(store);

    const overlap = await changes(
      items(policy).diff([{ id: 'a', value: '1' }], index),
      store,
    );

    assert.deepEqual([overlap.inserted, overlap.updated], [[], []]);
    assert.deepEqual([...store.snapshot.keys()], ['["a"]']);
    await assert.rejects(
      Array.fromAsync(
        items(policy).diff(
          [
            { id: 'a', value: '1' },
            { id: 'a', value: '1' },
          ],
          branch,
          { continues: true },
        ),
      ),
      /Snapshot items returned id a twice in one scan/,
    );
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a new scan judges again a key the previous scan listed`, async () => {
    const policy = new ClosedWorld();
    await using index = await strategy.plain();
    await changes(
      items(policy).diff(
        [
          { id: 'a', value: '1' },
          { id: 'b', value: '1' },
        ],
        index,
        { continues: true },
      ),
    );
    const ended = await changes(items(policy).diff([], index));

    await changes(
      items(policy).diff([{ id: 'b', value: '1' }], index, {
        continues: true,
      }),
    );
    const nextEnded = await changes(items(policy).diff([], index));

    assert.deepEqual(ended.deleted, []);
    assert.deepEqual(nextEnded.deleted, ['a']);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a diff that fails or stops before its state leaves the index as the last finished diff left it`, async () => {
    const policy = new ClosedWorld();
    await using index = await strategy.plain();
    await changes(
      items(policy).diff(
        [
          { id: 'a', value: '1' },
          { id: 'b', value: '1' },
        ],
        index,
      ),
    );
    function* failing() {
      yield { id: 'a', value: '2' };
      yield { id: 'c', value: '1' };
      throw new Error('The upstream failed');
    }

    await assert.rejects(
      Array.fromAsync(items(policy).diff(failing(), index)),
      /The upstream failed/,
    );
    for await (const change of items(policy).diff(
      [{ id: 'd', value: '1' }],
      index,
    ))
      if (change.type === 'insert') break;
    const next = await changes(
      items(policy).diff([{ id: 'a', value: '1' }], index),
    );

    assert.deepEqual(
      [next.inserted, next.updated, next.deleted],
      [[], [], ['b']],
    );
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a grouped diff that fails or stops before its state leaves the index as the last finished diff left it`, async () => {
    const policy = new ClosedWorld();
    await using index = await strategy.grouped();
    await groupChanges(
      items(policy).diffGroups(
        [
          group('one', 'v1', [{ id: 'a', value: '1' }]),
          group('two', 'v1', [{ id: 'b', value: '1' }]),
        ],
        index,
      ),
    );
    function* failing() {
      yield group('one', 'v2', [
        { id: 'a', value: '2' },
        { id: 'b', value: '1' },
      ]);
      yield { key: 'three', failed: true } as const;
      throw new Error('The upstream failed');
    }

    await assert.rejects(
      Array.fromAsync(items(policy).diffGroups(failing(), index)),
      /The upstream failed/,
    );
    for await (const change of items(policy).diffGroups(
      [group('four', 'v1', [{ id: 'd', value: '1' }])],
      index,
      { continues: true },
    ))
      if (change.type === 'insert') break;
    const next = await groupChanges(
      items(policy).diffGroups([group('one', 'v1', [])], index),
    );

    assert.deepEqual(
      [next.inserted, next.updated, next.deleted],
      [[], [], ['b']],
    );
    assert.deepEqual(keysOf(next.state), {
      groups: { put: [], remove: ['two'] },
      unknown: { put: [], remove: [] },
      listed: { put: [], remove: [] },
    });
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a grouped scan keeps an unchanged group unread, follows a record that moves between groups, and keeps unknown keys after their group vanishes`, async () => {
    const everything = new Coverage(() => true);
    const unread: SnapshotGroup<Item> = {
      key: 'one',
      fingerprint: 'v1',
      records: () => {
        throw new Error('An unchanged group was read');
      },
    };
    await using index = await strategy.grouped();
    const store = groupedStore();
    const first = await groupChanges(
      items(everything).diffGroups(
        [
          group('one', 'v1', [{ id: 'a', value: '1' }]),
          group('two', 'v1', [{ id: 'b', value: '1' }]),
        ],
        index,
      ),
      store,
    );

    // two empties and three takes b over unchanged.
    const moved = await groupChanges(
      items(everything).diffGroups(
        [
          unread,
          group('two', 'v2', []),
          group('three', 'v1', [{ id: 'b', value: '1' }]),
        ],
        index,
      ),
      store,
    );
    // three vanishes, outside what the scan covers.
    const evicted = await groupChanges(
      items(new Coverage(({ key }) => key.id !== 'b')).diffGroups(
        [unread, group('two', 'v2', [])],
        index,
      ),
      store,
    );
    const evictedUnknown = [...store.unknown.keys()];
    const covered = await groupChanges(
      items(everything).diffGroups([unread, group('two', 'v2', [])], index),
      store,
    );

    assert.deepEqual([first.inserted, first.updated], [['a', 'b'], []]);
    assert.deepEqual([moved.inserted, moved.updated], [[], []]);
    assert.deepEqual(moved.deleted, []);
    assert.deepEqual(evicted.deleted, []);
    assert.deepEqual(evictedUnknown, ['["b"]']);
    assert.deepEqual(covered.deleted, ['b']);
    assert.equal(store.unknown.size, 0);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a kept group keeps its saved fingerprint and records unread, so the scan deletes nothing and saves the same state`, async () => {
    const policy = new ClosedWorld();
    await using index = await strategy.grouped();
    const store = groupedStore();
    await groupChanges(
      items(policy).diffGroups(
        [
          group('one', 'v1', [{ id: 'a', value: '1' }]),
          group('two', 'v1', [{ id: 'b', value: '1' }]),
        ],
        index,
      ),
      store,
    );
    const first = entriesOf(store);

    const kept = await groupChanges(
      items(policy).diffGroups(
        [{ key: 'one', kept: true }, group('two', 'v1', [])],
        index,
      ),
      store,
    );

    assert.deepEqual([kept.inserted, kept.updated], [[], []]);
    assert.deepEqual(kept.deleted, []);
    assert.equal(entriesOf(store), first);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a group kept in a scan in parts is listed, so the part that ends the scan does not delete its records`, async () => {
    const policy = new ClosedWorld();
    await using index = await strategy.grouped();
    const store = groupedStore();
    await groupChanges(
      items(policy).diffGroups(
        [
          group('one', 'v1', [{ id: 'a', value: '1' }]),
          group('two', 'v1', [{ id: 'b', value: '1' }]),
          group('three', 'v1', [{ id: 'c', value: '1' }]),
        ],
        index,
      ),
      store,
    );
    const loadedOne = store.groups.get('one');

    await groupChanges(
      items(policy).diffGroups([{ key: 'one', kept: true }], index, {
        continues: true,
      }),
      store,
    );
    const last = await groupChanges(
      items(policy).diffGroups(
        [group('two', 'v1', [{ id: 'b', value: '1' }])],
        index,
      ),
      store,
    );

    assert.deepEqual(last.deleted, ['c']);
    assert.deepEqual(store.groups.get('one'), loadedOne);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a grouped scan in parts keeps the groups it has not reached and, at its last part, deletes the records of the groups no part listed`, async () => {
    const policy = new ClosedWorld();
    await using index = await strategy.grouped();
    const store = groupedStore();
    await groupChanges(
      items(policy).diffGroups(
        [
          group('one', 'v1', [{ id: 'a', value: '1' }]),
          group('two', 'v1', [{ id: 'b', value: '1' }]),
          group('three', 'v1', [{ id: 'c', value: '1' }]),
        ],
        index,
      ),
      store,
    );

    const first = await groupChanges(
      items(policy).diffGroups(
        [group('one', 'v2', [{ id: 'a', value: '2' }])],
        index,
        { continues: true },
      ),
      store,
    );
    const last = await groupChanges(
      items(policy).diffGroups(
        [group('two', 'v1', [{ id: 'b', value: '1' }])],
        index,
      ),
      store,
    );

    assert.deepEqual([first.inserted, first.updated], [[], ['a']]);
    assert.deepEqual(first.deleted, []);
    assert.deepEqual(last.deleted, ['c']);
    assert.deepEqual(new Set(store.groups.keys()), new Set(['one', 'two']));
  }),
);

// A source whose groups are complete partitions, such as the pages of a web
// crawl: a key that vanished from a group the scan listed again is deleted,
// and the key of a group the scan did not list expires. It keeps what each
// vanished key told it.
class ListedGroups extends DeletionPolicy {
  readonly vanishedRecords: VanishedRecord[] = [];
  override vanished(record: VanishedRecord): Verdict {
    this.vanishedRecords.push(record);
    return record.group?.listed === true ? 'deleted' : 'expired';
  }
}

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a vanished key names the group that held it and whether the scan listed that group, also in a scan in parts, and a key of an ungrouped scan names no group`, async () => {
    await using index = await strategy.grouped();
    await groupChanges(
      items(new ClosedWorld()).diffGroups(
        [
          group('one', 'v1', [
            { id: 'a', value: '1' },
            { id: 'b', value: '1' },
          ]),
          group('two', 'v1', [{ id: 'c', value: '1' }]),
          group('three', 'v1', [{ id: 'd', value: '1' }]),
        ],
        index,
      ),
    );
    const policy = new ListedGroups();

    await groupChanges(
      items(policy).diffGroups(
        [group('one', 'v2', [{ id: 'a', value: '1' }])],
        index,
        { continues: true },
      ),
    );
    const last = await groupChanges(
      items(policy).diffGroups(
        [group('two', 'v1', [{ id: 'c', value: '1' }])],
        index,
      ),
    );

    assert.deepEqual(last.deleted, ['b']);
    assert.deepEqual(
      policy.vanishedRecords.toSorted((left, right) =>
        String(left.key.id).localeCompare(String(right.key.id)),
      ),
      [
        { key: { id: 'b' }, group: { key: 'one', listed: true } },
        { key: { id: 'd' }, group: { key: 'three', listed: false } },
      ],
    );
    const ungrouped = new ListedGroups();
    await using plain = await strategy.plain();
    await changes(items(ungrouped).diff([{ id: 'a', value: '1' }], plain));
    await changes(items(ungrouped).diff([], plain));
    assert.deepEqual(ungrouped.vanishedRecords, [{ key: { id: 'a' } }]);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a group the scan failed to read keeps its saved fingerprint and records, so its keys neither vanish nor expire, and the scan that reads it again deletes only what it no longer gives`, async () => {
    const policy = new ListedGroups();
    await using index = await strategy.grouped();
    const store = groupedStore();
    await groupChanges(
      items(policy).diffGroups(
        [
          group('one', 'v1', [
            { id: 'a', value: '1' },
            { id: 'b', value: '1' },
          ]),
          group('two', 'v1', [{ id: 'c', value: '1' }]),
        ],
        index,
      ),
      store,
    );
    const loaded = entriesOf(store);

    const failed = await groupChanges(
      items(policy).diffGroups(
        [{ key: 'one', failed: true }, group('two', 'v1', [])],
        index,
      ),
      store,
    );
    const afterFailed = entriesOf(store);
    const reread = await groupChanges(
      items(policy).diffGroups(
        [group('one', 'v2', [{ id: 'a', value: '1' }]), group('two', 'v1', [])],
        index,
      ),
      store,
    );

    assert.deepEqual(
      [failed.inserted, failed.updated, failed.deleted],
      [[], [], []],
    );
    assert.equal(afterFailed, loaded);
    assert.deepEqual(reread.deleted, ['b']);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a failed group that the snapshot does not have keeps nothing and is no error, so the scan that reads it inserts its records`, async () => {
    const policy = new ListedGroups();
    await using index = await strategy.grouped();
    const store = groupedStore();
    await groupChanges(
      items(policy).diffGroups(
        [group('two', 'v1', [{ id: 'c', value: '1' }])],
        index,
      ),
      store,
    );
    const loaded = entriesOf(store);

    await groupChanges(
      items(policy).diffGroups(
        [{ key: 'one', failed: true }, group('two', 'v1', [])],
        index,
      ),
      store,
    );
    const afterFailed = entriesOf(store);
    const reread = await groupChanges(
      items(policy).diffGroups(
        [group('one', 'v1', [{ id: 'a', value: '1' }]), group('two', 'v1', [])],
        index,
      ),
      store,
    );

    assert.equal(afterFailed, loaded);
    assert.deepEqual([reread.inserted, reread.deleted], [['a'], []]);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a group failed in a part of a scan in parts keeps its keys through the part that ends the scan`, async () => {
    const policy = new ListedGroups();
    await using index = await strategy.grouped();
    const store = groupedStore();
    await groupChanges(
      items(policy).diffGroups(
        [
          group('one', 'v1', [{ id: 'a', value: '1' }]),
          group('two', 'v1', [{ id: 'b', value: '1' }]),
        ],
        index,
      ),
      store,
    );
    const loaded = entriesOf(store);

    await groupChanges(
      items(policy).diffGroups([{ key: 'one', failed: true }], index, {
        continues: true,
      }),
      store,
    );
    const last = await groupChanges(
      items(policy).diffGroups(
        [group('two', 'v1', [{ id: 'b', value: '1' }])],
        index,
      ),
      store,
    );

    assert.deepEqual(last.deleted, []);
    assert.equal(entriesOf(store), loaded);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a record that a read group gives, which a failed group of the same scan held, moved: it leaves the failed group with no change, before or after that group`, async () => {
    const policy = new ListedGroups();
    const store = groupedStore();
    {
      await using index = await strategy.grouped();
      await groupChanges(
        items(policy).diffGroups(
          [
            group('one', 'v1', [{ id: 'a', value: '1' }]),
            group('two', 'v1', [
              { id: 'b', value: '1' },
              { id: 'c', value: '1' },
            ]),
          ],
          index,
        ),
        store,
      );
    }
    const shifted = group('one', 'v2', [
      { id: 'a', value: '1' },
      { id: 'b', value: '1' },
    ]);
    const scans = [];

    for (const groups of [
      [shifted, { key: 'two', failed: true } as const],
      [{ key: 'two', failed: true } as const, shifted],
    ]) {
      await using index = await strategy.grouped(store);
      const after = copyOf(store);
      const scan = await groupChanges(
        items(policy).diffGroups(groups, index),
        after,
      );
      scans.push({
        changed: [scan.inserted, scan.updated, scan.deleted],
        groups: Object.fromEntries(
          [...after.groups].map(([key, saved]) => [
            key,
            Object.keys(storedGroup(saved).snapshot),
          ]),
        ),
      });
    }

    const moved = {
      changed: [[], [], []],
      groups: { one: ['["a"]', '["b"]'], two: ['["c"]'] },
    };
    assert.deepEqual(scans, [moved, moved]);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a record that vanishes from a group a continuing part reads again is deleted when the scan ends`, async () => {
    const policy = new ClosedWorld();
    await using index = await strategy.grouped();
    await groupChanges(
      items(policy).diffGroups(
        [
          group('one', 'v1', [
            { id: 'a', value: '1' },
            { id: 'b', value: '1' },
          ]),
          group('two', 'v1', [{ id: 'c', value: '1' }]),
        ],
        index,
      ),
    );

    const first = await groupChanges(
      items(policy).diffGroups(
        [group('one', 'v2', [{ id: 'a', value: '1' }])],
        index,
        { continues: true },
      ),
    );
    const last = await groupChanges(
      items(policy).diffGroups([group('two', 'v1', [])], index),
    );

    assert.deepEqual(first.deleted, []);
    assert.deepEqual(last.deleted, ['b']);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a key judged unknown stays through a continuing part, and the part that ends the scan judges it again`, async () => {
    await using index = await strategy.grouped();
    const store = groupedStore();
    await groupChanges(
      items(new Coverage(() => false)).diffGroups(
        [
          group('one', 'v1', [{ id: 'a', value: '1' }]),
          group('two', 'v1', [{ id: 'b', value: '1' }]),
        ],
        index,
      ),
      store,
    );
    // b vanishes where the scan cannot tell: unknown.
    await groupChanges(
      items(new Coverage(() => false)).diffGroups(
        [group('one', 'v1', [])],
        index,
      ),
      store,
    );
    const uncovered = [...store.unknown.keys()];

    const part = await groupChanges(
      items(new Coverage(() => true)).diffGroups(
        [group('one', 'v1', [])],
        index,
        { continues: true },
      ),
      store,
    );
    const last = await groupChanges(
      items(new Coverage(() => true)).diffGroups(
        [group('one', 'v1', [])],
        index,
      ),
      store,
    );

    assert.deepEqual(uncovered, ['["b"]']);
    assert.deepEqual(part.deleted, []);
    assert.deepEqual(last.deleted, ['b']);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a record that moves into a group a later part lists is judged with that group, not with the group an earlier part listed`, async () => {
    const policy = new ClosedWorld();
    await using index = await strategy.grouped();
    await groupChanges(
      items(policy).diffGroups(
        [
          group('one', 'v1', [{ id: 'a', value: '1' }]),
          group('two', 'v1', [{ id: 'b', value: '1' }]),
        ],
        index,
      ),
    );
    await groupChanges(
      items(policy).diffGroups([group('two', 'v1', [])], index, {
        continues: true,
      }),
    );
    // b moved from two into one.
    const moved = await groupChanges(
      items(policy).diffGroups(
        [
          group('one', 'v2', [
            { id: 'a', value: '1' },
            { id: 'b', value: '1' },
          ]),
        ],
        index,
      ),
    );

    // b leaves one; two, unchanged and unread, must not still vouch for it.
    const removed = await groupChanges(
      items(policy).diffGroups(
        [group('one', 'v3', [{ id: 'a', value: '1' }]), group('two', 'v1', [])],
        index,
      ),
    );

    assert.deepEqual([moved.inserted, moved.updated], [[], []]);
    assert.deepEqual(moved.deleted, []);
    assert.deepEqual(removed.deleted, ['b']);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a grouped scan inserts a record whose key no group had and updates a changed record, also when it moves to another group`, async () => {
    const policy = new ClosedWorld();
    await using index = await strategy.grouped();
    const first = await groupChanges(
      items(policy).diffGroups(
        [
          group('one', 'v1', [
            { id: 'a', value: '1' },
            { id: 'b', value: '1' },
          ]),
        ],
        index,
      ),
    );

    const second = await groupChanges(
      items(policy).diffGroups(
        [
          group('one', 'v2', [{ id: 'a', value: '2' }]),
          group('two', 'v1', [
            { id: 'b', value: '2' },
            { id: 'c', value: '1' },
          ]),
        ],
        index,
      ),
    );

    assert.deepEqual([first.inserted, first.updated], [['a', 'b'], []]);
    assert.deepEqual([second.inserted, second.updated], [['c'], ['a', 'b']]);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a key judged unknown that a later scan lists changed is an update, since the snapshot still has it`, async () => {
    const outside = new Coverage(({ key }) => key.id !== 'b');
    const everything = new Coverage(() => true);
    await using plain = await strategy.plain();
    await using grouped = await strategy.grouped();
    const store = groupedStore();
    await changes(
      items(everything).diff(
        [
          { id: 'a', value: '1' },
          { id: 'b', value: '1' },
        ],
        plain,
      ),
    );
    await groupChanges(
      items(everything).diffGroups(
        [
          group('one', 'v1', [{ id: 'a', value: '1' }]),
          group('two', 'v1', [{ id: 'b', value: '1' }]),
        ],
        grouped,
      ),
      store,
    );
    await changes(items(outside).diff([{ id: 'a', value: '1' }], plain));
    await groupChanges(
      items(outside).diffGroups(
        [group('one', 'v1', [{ id: 'a', value: '1' }])],
        grouped,
      ),
      store,
    );
    const evictedUnknown = [...store.unknown.keys()];

    const returned = await changes(
      items(everything).diff(
        [
          { id: 'a', value: '1' },
          { id: 'b', value: '2' },
        ],
        plain,
      ),
    );
    const groupsReturned = await groupChanges(
      items(everything).diffGroups(
        [
          group('one', 'v1', [{ id: 'a', value: '1' }]),
          group('two', 'v2', [{ id: 'b', value: '2' }]),
        ],
        grouped,
      ),
    );

    assert.deepEqual(evictedUnknown, ['["b"]']);
    assert.deepEqual([returned.inserted, returned.updated], [[], ['b']]);
    assert.deepEqual(
      [groupsReturned.inserted, groupsReturned.updated],
      [[], ['b']],
    );
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a part of a scan in parts puts only the group it read and lists only that group`, async () => {
    const policy = new ClosedWorld();
    await using index = await strategy.grouped();
    const store = groupedStore();
    await groupChanges(
      items(policy).diffGroups(
        [
          group('one', 'v1', [{ id: 'a', value: '1' }]),
          group('two', 'v1', [{ id: 'b', value: '1' }]),
          group('three', 'v1', [{ id: 'c', value: '1' }]),
        ],
        index,
      ),
      store,
    );

    const first = await groupChanges(
      items(policy).diffGroups(
        [group('one', 'v2', [{ id: 'a', value: '2' }])],
        index,
        { continues: true },
      ),
      store,
    );
    const second = await groupChanges(
      items(policy).diffGroups(
        [group('two', 'v2', [{ id: 'b', value: '2' }])],
        index,
        { continues: true },
      ),
      store,
    );

    const nothing = { put: [], remove: [] };
    assert.deepEqual(keysOf(first.state), {
      groups: { put: ['one'], remove: [] },
      unknown: nothing,
      listed: { put: ['one'], remove: [] },
    });
    assert.deepEqual(keysOf(second.state), {
      groups: { put: ['two'], remove: [] },
      unknown: nothing,
      listed: { put: ['two'], remove: [] },
    });
    assert.deepEqual(first.state.groups.put.get('one'), {
      fingerprint: 'v2',
      snapshot: { '["a"]': 'nIxjaJfvAEBXK8JbMcgyI6oYcBNEUxrSekNyb60wviI' },
    });
    assert.deepEqual([...store.listed.keys()].sort(), ['one', 'two']);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a group whose fingerprint did not change and a kept group put no group, and a rescan that changed nothing puts and removes nothing`, async () => {
    const policy = new ClosedWorld();
    await using index = await strategy.grouped();
    const loaded = await groupChanges(
      items(policy).diffGroups(
        [
          group('one', 'v1', [{ id: 'a', value: '1' }]),
          group('two', 'v1', [{ id: 'b', value: '1' }]),
          group('three', 'v1', [{ id: 'c', value: '1' }]),
        ],
        index,
      ),
    );

    const scan = await groupChanges(
      items(policy).diffGroups(
        [
          group('one', 'v1', [{ id: 'a', value: '1' }]),
          { key: 'two', kept: true },
          group('three', 'v2', [{ id: 'c', value: '2' }]),
        ],
        index,
      ),
    );
    const again = await groupChanges(
      items(policy).diffGroups(
        [
          group('one', 'v1', [{ id: 'a', value: '1' }]),
          { key: 'two', kept: true },
          group('three', 'v2', [{ id: 'c', value: '2' }]),
        ],
        index,
      ),
    );

    const nothing = { put: [], remove: [] };
    assert.deepEqual(keysOf(loaded.state), {
      groups: { put: ['one', 'three', 'two'], remove: [] },
      unknown: nothing,
      listed: nothing,
    });
    assert.deepEqual(keysOf(scan.state), {
      groups: { put: ['three'], remove: [] },
      unknown: nothing,
      listed: nothing,
    });
    assert.deepEqual(keysOf(again.state), {
      groups: nothing,
      unknown: nothing,
      listed: nothing,
    });
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a record that moves out of a group the diff did not read puts that group without the record, for a failed group and for a group a part has not reached`, async () => {
    const policy = new ClosedWorld();
    const store = groupedStore();
    {
      await using index = await strategy.grouped();
      await groupChanges(
        items(policy).diffGroups(
          [
            group('one', 'v1', [{ id: 'a', value: '1' }]),
            group('two', 'v1', [
              { id: 'b', value: '1' },
              { id: 'c', value: '1' },
            ]),
            group('three', 'v1', [{ id: 'd', value: '1' }]),
          ],
          index,
        ),
        store,
      );
    }
    const shifted = group('one', 'v2', [
      { id: 'a', value: '1' },
      { id: 'b', value: '1' },
    ]);
    await using failedIndex = await strategy.grouped(store);
    await using partIndex = await strategy.grouped(store);

    const failed = await groupChanges(
      items(policy).diffGroups(
        [shifted, { key: 'two', failed: true }, { key: 'three', kept: true }],
        failedIndex,
      ),
    );
    const part = await groupChanges(
      items(policy).diffGroups([shifted], partIndex, { continues: true }),
    );

    for (const { state } of [failed, part]) {
      assert.deepEqual([...state.groups.put.keys()].sort(), ['one', 'two']);
      assert.deepEqual(
        Object.keys(state.groups.put.get('two')?.snapshot ?? {}),
        ['["c"]'],
      );
      assert.equal(state.groups.put.get('two')?.fingerprint, 'v1');
    }
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a key that vanishes in a part waits in unknown with the group that held it, a later part does not put it again, and the last part deletes it and removes it from unknown`, async () => {
    await using index = await strategy.grouped();
    const store = groupedStore();
    const loaded = await groupChanges(
      items(new ClosedWorld()).diffGroups(
        [
          group('one', 'v1', [
            { id: 'a', value: '1' },
            { id: 'b', value: '1' },
          ]),
          group('two', 'v1', [{ id: 'c', value: '1' }]),
        ],
        index,
      ),
      store,
    );
    const policy = new ListedGroups();

    const part = await groupChanges(
      items(policy).diffGroups(
        [group('one', 'v2', [{ id: 'a', value: '1' }])],
        index,
        { continues: true },
      ),
      store,
    );
    const waitingInStore = store.unknown.get('["b"]');
    // b still waits, unchanged.
    const next = await groupChanges(
      items(policy).diffGroups([], index, { continues: true }),
      store,
    );
    const last = await groupChanges(
      items(policy).diffGroups(
        [group('two', 'v1', [{ id: 'c', value: '1' }])],
        index,
      ),
      store,
    );

    const waiting = {
      saved: loaded.state.groups.put.get('one')?.snapshot['["b"]'],
      holder: 'one',
    };
    assert.deepEqual([...part.state.unknown.put], [['["b"]', waiting]]);
    assert.deepEqual(waitingInStore, waiting);
    assert.deepEqual(keysOf(next.state).unknown, { put: [], remove: [] });
    assert.deepEqual(last.deleted, ['b']);
    assert.deepEqual(policy.vanishedRecords, [
      { key: { id: 'b' }, group: { key: 'one', listed: true } },
    ]);
    assert.deepEqual([...last.state.unknown.remove], ['["b"]']);
    assert.equal(store.unknown.size, 0);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: the last part removes every listed group and every group that the scan neither listed nor failed to read`, async () => {
    const policy = new ClosedWorld();
    await using index = await strategy.grouped();
    const store = groupedStore();
    await groupChanges(
      items(policy).diffGroups(
        [
          group('one', 'v1', [{ id: 'a', value: '1' }]),
          group('two', 'v1', [{ id: 'b', value: '1' }]),
          group('three', 'v1', [{ id: 'c', value: '1' }]),
          group('four', 'v1', [{ id: 'd', value: '1' }]),
        ],
        index,
      ),
      store,
    );
    await groupChanges(
      items(policy).diffGroups(
        [group('one', 'v1', [{ id: 'a', value: '1' }])],
        index,
        { continues: true },
      ),
      store,
    );

    const last = await groupChanges(
      items(policy).diffGroups(
        [
          { key: 'two', failed: true },
          { key: 'three', kept: true },
        ],
        index,
      ),
      store,
    );

    assert.deepEqual(last.deleted, ['d']);
    assert.deepEqual(keysOf(last.state), {
      groups: { put: [], remove: ['four'] },
      unknown: { put: [], remove: [] },
      listed: { put: [], remove: ['one'] },
    });
    assert.deepEqual([...store.groups.keys()].sort(), ['one', 'three', 'two']);
    assert.equal(store.listed.size, 0);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a failed group that no record moved out of puts no group and is listed, also one that the snapshot does not have`, async () => {
    const policy = new ClosedWorld();
    await using index = await strategy.grouped();
    await groupChanges(
      items(policy).diffGroups(
        [group('one', 'v1', [{ id: 'a', value: '1' }])],
        index,
      ),
    );

    const part = await groupChanges(
      items(policy).diffGroups(
        [
          { key: 'one', failed: true },
          { key: 'new', failed: true },
        ],
        index,
        { continues: true },
      ),
    );
    const last = await groupChanges(items(policy).diffGroups([], index));

    assert.deepEqual(keysOf(part.state), {
      groups: { put: [], remove: [] },
      unknown: { put: [], remove: [] },
      listed: { put: ['new', 'one'], remove: [] },
    });
    assert.deepEqual(last.deleted, []);
    assert.deepEqual(keysOf(last.state), {
      groups: { put: [], remove: [] },
      unknown: { put: [], remove: [] },
      listed: { put: [], remove: ['new', 'one'] },
    });
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a store that folds the changes of each diff into its saved entries and fills a new index with them gets the same next diff as a caller that keeps one index`, async () => {
    // u leaves the scan where the scan cannot tell, so it stays unknown. Every
    // other key is judged by its group, which a store must keep for it.
    const policy = new (class extends ListedGroups {
      override vanished(record: VanishedRecord): Verdict {
        return record.key.id === 'u' ? 'unknown' : super.vanished(record);
      }
    })();
    const scans: {
      groups: Parameters<SnapshotDifferential<Item>['diffGroups']>[0];
      continues?: boolean;
    }[] = [
      {
        groups: [
          group('one', 'v1', [
            { id: 'a', value: '1' },
            { id: 'b', value: '1' },
          ]),
          group('two', 'v1', [
            { id: 'c', value: '1' },
            { id: 'u', value: '1' },
          ]),
          group('three', 'v1', [{ id: 'd', value: '1' }]),
        ],
      },
      // b vanishes from one and waits with its holder; u vanishes too.
      {
        groups: [group('one', 'v2', [{ id: 'a', value: '2' }])],
        continues: true,
      },
      // c moves into four; two failed.
      {
        groups: [
          { key: 'two', failed: true },
          group('four', 'v1', [{ id: 'c', value: '1' }]),
        ],
        continues: true,
      },
      // The last part: b vanished from one, which a part listed, so it is
      // deleted; three is not listed, so d expires.
      { groups: [{ key: 'four', kept: true }] },
      // A scan that reads two again and lists u changed.
      {
        groups: [
          group('one', 'v2', [{ id: 'a', value: '2' }]),
          group('two', 'v2', [{ id: 'u', value: '2' }]),
          { key: 'four', kept: true },
        ],
      },
    ];
    const differential = items(policy);
    await using kept = await strategy.grouped();
    const store = groupedStore();
    const results = [];

    for (const { groups, continues = false } of scans) {
      const along = await groupChanges(
        differential.diffGroups(groups, kept, { continues }),
      );
      await using filled = await strategy.grouped(store);
      const folded = await groupChanges(
        differential.diffGroups(groups, filled, { continues }),
        store,
      );
      results.push({ along, folded });
    }

    for (const { along, folded } of results) {
      assert.deepEqual(
        [folded.inserted, folded.updated, folded.deleted],
        [along.inserted, along.updated, along.deleted],
      );
      assert.deepEqual(folded.state, along.state);
    }
    assert.deepEqual(
      results.map(({ along }) => [
        along.inserted,
        along.updated,
        along.deleted,
      ]),
      [
        [['a', 'b', 'c', 'u', 'd'], [], []],
        [[], ['a'], []],
        [[], [], []],
        [[], [], ['b']],
        [[], ['u'], []],
      ],
    );
  }),
);

// A grouped snapshot that diffGroups writes: one group, a key that waits for
// it, and the group listed.
function savedEntry() {
  const group = { fingerprint: 'v1', snapshot: { '["a"]': 'f' } };
  const valid = {
    groups: new Map<string, unknown>([['one', group]]),
    unknown: new Map<string, unknown>([
      ['["b"]', { saved: 'f', holder: 'one' }],
    ]),
    listed: new Map<string, unknown>([['one', true]]),
  };
  return { group, valid };
}

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: an index reads the saved entries that diffGroups wrote, and lists a failed group that the snapshot does not have`, async () => {
    const policy = new ListedGroups();
    const { valid } = savedEntry();
    await using index = await strategy.grouped(valid);
    await using failed = await strategy.grouped({
      ...valid,
      listed: new Map([['new', true]]),
    });

    const last = await groupChanges(items(policy).diffGroups([], index));
    const lastOfFailed = await groupChanges(
      items(new ClosedWorld()).diffGroups([], failed),
    );

    // one is listed, so it keeps a, and b, which waited for one, is judged
    // with one listed.
    assert.deepEqual(last.deleted, ['b']);
    assert.deepEqual(policy.vanishedRecords, [
      { key: { id: 'b' }, group: { key: 'one', listed: true } },
    ]);
    assert.deepEqual(keysOf(last.state), {
      groups: { put: [], remove: [] },
      unknown: { put: [], remove: ['["b"]'] },
      listed: { put: [], remove: ['one'] },
    });
    // A failed group that the snapshot does not have is listed with no group.
    assert.deepEqual(keysOf(lastOfFailed.state).listed, {
      put: [],
      remove: ['new'],
    });
  }),
);

void test.each(
  [
    {
      name: 'a group that is not an object',
      saved: ({ valid }: ReturnType<typeof savedEntry>) => ({
        ...valid,
        groups: new Map([['one', 'v1']]),
      }),
    },
    {
      name: 'a fingerprint that is a number',
      saved: ({ valid, group }: ReturnType<typeof savedEntry>) => ({
        ...valid,
        groups: new Map([['one', { ...group, fingerprint: 1 }]]),
      }),
    },
    {
      name: 'a snapshot entry that is a number',
      saved: ({ valid, group }: ReturnType<typeof savedEntry>) => ({
        ...valid,
        groups: new Map([['one', { ...group, snapshot: { a: 1 } }]]),
      }),
    },
    {
      name: 'a waiting key that is not an object',
      saved: ({ valid }: ReturnType<typeof savedEntry>) => ({
        ...valid,
        unknown: new Map([['["b"]', 'f']]),
      }),
    },
    {
      name: 'a waiting key whose saved fingerprint is a list',
      saved: ({ valid }: ReturnType<typeof savedEntry>) => ({
        ...valid,
        unknown: new Map([['["b"]', { saved: ['f'] }]]),
      }),
    },
    {
      name: 'a waiting key whose holder is a number',
      saved: ({ valid }: ReturnType<typeof savedEntry>) => ({
        ...valid,
        unknown: new Map([['["b"]', { saved: 'f', holder: 1 }]]),
      }),
    },
    {
      name: 'a listed group whose value is text',
      saved: ({ valid }: ReturnType<typeof savedEntry>) => ({
        ...valid,
        listed: new Map([['one', 'yes']]),
      }),
    },
    {
      // A waiting key's holder is a group of the snapshot.
      name: 'a waiting key whose holder is not a group of the snapshot',
      saved: ({ valid }: ReturnType<typeof savedEntry>) => ({
        ...valid,
        unknown: new Map([['["b"]', { saved: 'f', holder: 'two' }]]),
      }),
    },
    {
      name: 'a listed group whose value is false',
      saved: () => {
        const none = new Map<string, unknown>();
        return {
          groups: none,
          unknown: none,
          listed: new Map([['one', false]]),
        };
      },
    },
    {
      name: 'a key that two groups hold',
      saved: ({ valid, group }: ReturnType<typeof savedEntry>) => ({
        ...valid,
        groups: new Map([
          ['one', group],
          ['two', group],
        ]),
      }),
    },
    {
      name: 'a key that a group holds and that waits in no group',
      saved: ({ valid }: ReturnType<typeof savedEntry>) => ({
        ...valid,
        unknown: new Map([['["a"]', { saved: 'f', holder: 'one' }]]),
      }),
    },
  ].flatMap((row) => strategies.map((strategy) => ({ ...row, strategy }))),
  (row) =>
    test(`${row.strategy.name}: an index rejects a saved entry that diffGroups did not write, and names the entry: ${row.name}`, async () => {
      const saved = row.saved(savedEntry());

      await assert.rejects(
        row.strategy.grouped(saved),
        (error) =>
          error instanceof TypeError &&
          /^Saved entry .+ of (?:groups|unknown|listed) is not one that a snapshot differential wrote$/.test(
            error.message,
          ),
      );
    }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: the first scan of an empty index puts every group it reads with its records sorted by key, yields an insert for each record, and lists nothing`, async () => {
    const policy = new ClosedWorld();
    await using index = await strategy.grouped();

    const first = await groupChanges(
      items(policy).diffGroups(
        [
          group('one', 'v1', [
            { id: 'b', value: '1' },
            { id: 'a', value: '1' },
          ]),
          group('two', null, [{ id: 'c', value: '1' }]),
        ],
        index,
      ),
    );

    assert.deepEqual(first.inserted, ['b', 'a', 'c']);
    assert.deepEqual(keysOf(first.state), {
      groups: { put: ['one', 'two'], remove: [] },
      unknown: { put: [], remove: [] },
      listed: { put: [], remove: [] },
    });
    assert.deepEqual(
      Object.keys(first.state.groups.put.get('one')?.snapshot ?? {}),
      ['["a"]', '["b"]'],
    );
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a record that moves out of an unread group leaves the rest of its records sorted by key`, async () => {
    const policy = new ClosedWorld();
    await using index = await strategy.grouped();
    await groupChanges(
      items(policy).diffGroups(
        [
          group('one', 'v1', [
            { id: 'c', value: '1' },
            { id: 'b', value: '1' },
            { id: 'a', value: '1' },
          ]),
        ],
        index,
      ),
    );

    const moved = await groupChanges(
      items(policy).diffGroups(
        [
          { key: 'one', failed: true },
          group('two', 'v1', [{ id: 'b', value: '1' }]),
        ],
        index,
      ),
    );

    assert.deepEqual(
      Object.keys(moved.state.groups.put.get('one')?.snapshot ?? {}),
      ['["a"]', '["c"]'],
    );
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: an index made from a store's entries leaves those entries as they are, through a scan in parts that moves, fails, keeps and judges`, async () => {
    const policy = new Coverage(({ key }) => key.id !== 'u');
    const scans: {
      groups: Parameters<SnapshotDifferential<Item>['diffGroups']>[0];
      continues?: boolean;
    }[] = [
      {
        groups: [
          group('one', 'v1', [
            { id: 'a', value: '1' },
            { id: 'b', value: '1' },
          ]),
          group('two', 'v1', [
            { id: 'c', value: '1' },
            { id: 'u', value: '1' },
          ]),
        ],
      },
      {
        groups: [group('one', 'v2', [{ id: 'a', value: '1' }])],
        continues: true,
      },
      {
        groups: [
          { key: 'two', failed: true },
          group('three', 'v1', [{ id: 'c', value: '1' }]),
        ],
        continues: true,
      },
      { groups: [{ key: 'three', kept: true }] },
      // two leaves the scan, so u is judged unknown, and stays.
      {
        groups: [
          group('one', 'v2', [{ id: 'a', value: '1' }]),
          { key: 'three', kept: true },
        ],
      },
      {
        groups: [
          group('one', 'v2', [{ id: 'a', value: '1' }]),
          { key: 'three', kept: true },
        ],
      },
    ];
    const differential = items(policy);
    const store = groupedStore();
    const unchanged = [];

    for (const { groups, continues = false } of scans) {
      const before = entriesOf(store);
      await using index = await strategy.grouped(store);
      const scan = await groupChanges(
        differential.diffGroups(groups, index, { continues }),
      );
      unchanged.push(entriesOf(store) === before);
      fold(store.groups, scan.state.groups);
      fold(store.unknown, scan.state.unknown);
      fold(store.listed, scan.state.listed);
    }

    assert.deepEqual(unchanged, [true, true, true, true, true, true]);
    assert.equal(store.unknown.size, 1);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a group that a later part of the open scan lists again with the same fingerprint puts nothing`, async () => {
    const policy = new ClosedWorld();
    await using index = await strategy.grouped();
    await groupChanges(
      items(policy).diffGroups(
        [
          group('one', 'v1', [{ id: 'a', value: '1' }]),
          group('two', 'v1', [{ id: 'b', value: '1' }]),
        ],
        index,
      ),
    );
    await groupChanges(
      items(policy).diffGroups(
        [group('one', 'v2', [{ id: 'a', value: '2' }])],
        index,
        { continues: true },
      ),
    );

    const again = await groupChanges(
      items(policy).diffGroups(
        [group('one', 'v2', [{ id: 'a', value: '2' }])],
        index,
        { continues: true },
      ),
    );

    const nothing = { put: [], remove: [] };
    assert.deepEqual(keysOf(again.state), {
      groups: nothing,
      unknown: nothing,
      listed: nothing,
    });
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a waiting key that a later part lists again leaves unknown with its holder, and the last part does not judge it`, async () => {
    await using index = await strategy.grouped();
    const store = groupedStore();
    await groupChanges(
      items(new ClosedWorld()).diffGroups(
        [
          group('one', 'v1', [
            { id: 'a', value: '1' },
            { id: 'b', value: '1' },
          ]),
          group('two', 'v1', [{ id: 'c', value: '1' }]),
        ],
        index,
      ),
      store,
    );
    const policy = new ListedGroups();
    await groupChanges(
      items(policy).diffGroups(
        [group('one', 'v2', [{ id: 'a', value: '1' }])],
        index,
        { continues: true },
      ),
      store,
    );

    // b comes back in two, unchanged.
    const back = await groupChanges(
      items(policy).diffGroups(
        [
          group('two', 'v2', [
            { id: 'b', value: '1' },
            { id: 'c', value: '1' },
          ]),
        ],
        index,
        { continues: true },
      ),
      store,
    );
    const unknownAfterBack = store.unknown.size;
    const last = await groupChanges(items(policy).diffGroups([], index), store);

    assert.deepEqual([back.inserted, back.updated], [[], []]);
    assert.deepEqual([...back.state.unknown.remove], ['["b"]']);
    assert.equal(unknownAfterBack, 0);
    assert.deepEqual(last.deleted, []);
    assert.deepEqual(policy.vanishedRecords, []);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a key judged unknown stays in unknown with no holder and no put or remove, through a scan in parts and through a rescan`, async () => {
    const store = groupedStore();
    const policy = new Coverage(() => false);
    const loaded = groupedStore();
    {
      await using index = await strategy.grouped();
      await groupChanges(
        items(new ClosedWorld()).diffGroups(
          [
            group('one', 'v1', [{ id: 'a', value: '1' }]),
            group('two', 'v1', [{ id: 'b', value: '1' }]),
          ],
          index,
        ),
        store,
      );
      fold(loaded.groups, { put: new Map(store.groups), remove: new Set() });
      // b vanishes with two, where the scan cannot tell.
      await groupChanges(
        items(policy).diffGroups(
          [group('one', 'v1', [{ id: 'a', value: '1' }])],
          index,
        ),
        store,
      );
    }
    const judged = new Map(store.unknown);
    await using parts = await strategy.grouped(store);
    await using rescanned = await strategy.grouped(store);

    const part = await groupChanges(
      items(policy).diffGroups([{ key: 'one', kept: true }], parts, {
        continues: true,
      }),
    );
    const last = await groupChanges(items(policy).diffGroups([], parts));
    const rescan = await groupChanges(
      items(policy).diffGroups([{ key: 'one', kept: true }], rescanned),
    );

    const two: unknown[] = Object.values(
      storedGroup(loaded.groups.get('two')).snapshot,
    );
    assert.deepEqual([...judged], [['["b"]', { saved: two[0] }]]);
    for (const { state } of [part, last, rescan])
      assert.deepEqual(keysOf(state).unknown, { put: [], remove: [] });
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a waiting key that the last part judges unknown stays in unknown without its holder`, async () => {
    await using index = await strategy.grouped();
    const loaded = await groupChanges(
      items(new ClosedWorld()).diffGroups(
        [
          group('one', 'v1', [
            { id: 'a', value: '1' },
            { id: 'b', value: '1' },
          ]),
        ],
        index,
      ),
    );
    const policy = new Coverage(() => false);
    const part = await groupChanges(
      items(policy).diffGroups(
        [group('one', 'v2', [{ id: 'a', value: '1' }])],
        index,
        { continues: true },
      ),
    );

    const last = await groupChanges(items(policy).diffGroups([], index));

    const saved = loaded.state.groups.put.get('one')?.snapshot['["b"]'];
    assert.deepEqual(part.state.unknown.put.get('["b"]'), {
      saved,
      holder: 'one',
    });
    assert.deepEqual([...last.state.unknown.put], [['["b"]', { saved }]]);
    assert.deepEqual(last.deleted, []);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a group with no fingerprint survives the store and is read again at the next scan`, async () => {
    const differential = items(new ClosedWorld());
    const store = groupedStore();
    {
      await using index = await strategy.grouped();
      await groupChanges(
        differential.diffGroups(
          [group('one', null, [{ id: 'a', value: '1' }])],
          index,
        ),
        store,
      );
    }
    await using index = await strategy.grouped(store);
    let reads = 0;

    const next = await groupChanges(
      differential.diffGroups(
        [
          {
            key: 'one',
            fingerprint: null,
            records: () => {
              reads++;
              return [{ id: 'a', value: '2' }];
            },
          },
        ],
        index,
      ),
    );

    assert.equal(storedGroup(store.groups.get('one')).fingerprint, null);
    assert.equal(reads, 1);
    assert.deepEqual(next.updated, ['a']);
    assert.deepEqual([...next.state.groups.put.keys()], ['one']);
    assert.equal(next.state.groups.put.get('one')?.fingerprint, null);
  }),
);

// Diffs one scan with a new index of the strategy, filled with what the store
// saved, and saves the snapshot changes in the store: the snapshot survives
// a store between two scans. Gives each change but the state as text, and
// each deleted key as the differential gives it.
async function scanned<Data extends Record<string, unknown>>(
  strategy: (typeof strategies)[number],
  differential: SnapshotDifferential<Data>,
  records: Iterable<Data>,
  store: PlainStore,
): Promise<unknown[]> {
  await using index = await strategy.plain(store);
  const yielded: unknown[] = [];
  for await (const change of differential.diff(records, index))
    if ('state' in change) {
      fold(store.snapshot, read(change.state.snapshot));
      fold(store.listed, read(change.state.listed));
    } else if (change.type === 'delete') yielded.push(change.key.id);
    else yielded.push(`${change.type} ${String(change.record.id)}`);
  return yielded;
}

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a record that holds bytes diffs by its bytes: equal bytes in a Buffer or a view change nothing, and other bytes or a string or numbers in their place update`, async () => {
    type Attachment = { readonly id: string; readonly body: unknown };
    const attachments = new SnapshotDifferential<Attachment>({
      name: 'attachments',
      primaryKey: ['id'],
      key: (record) => [record.id],
      policy: new ClosedWorld(),
    });
    const store = plainStore();
    await scanned(
      strategy,
      attachments,
      [
        { id: 'same', body: new Uint8Array([1, 2, 3]) },
        { id: 'bytes', body: { nested: [new Uint8Array([1, 2, 3])] } },
        { id: 'string', body: new Uint8Array([1, 2, 3]) },
        { id: 'numbers', body: new Uint8Array([1, 2, 3]) },
      ],
      store,
    );

    const second = await scanned(
      strategy,
      attachments,
      [
        { id: 'same', body: Buffer.from([0, 1, 2, 3]).subarray(1) },
        { id: 'bytes', body: { nested: [new Uint8Array([1, 2, 4])] } },
        { id: 'string', body: 'AQID' },
        { id: 'numbers', body: [1, 2, 3] },
      ],
      store,
    );

    assert.deepEqual(second, [
      'update bytes',
      'update string',
      'update numbers',
    ]);
  }),
);

void test.each(
  [
    { name: 'a Uint16Array', value: new Uint16Array([1]) },
    { name: 'a Uint8ClampedArray', value: new Uint8ClampedArray([1]) },
    { name: 'a Date', value: new Date(0) },
    { name: 'a Map', value: new Map([['inner', 1]]) },
    {
      name: 'an instance of a class',
      value: new (class Inner {
        inner = 1;
      })(),
    },
    { name: '-0', value: -0 },
    { name: 'NaN', value: Number.NaN },
    { name: 'an undefined property', value: { inner: undefined } },
  ],
  (row) =>
    test(`a record that holds a value JSON cannot hold with no change, other than bytes, fails: ${row.name}`, async () => {
      const loose = new SnapshotDifferential<Record<string, unknown>>({
        name: 'loose',
        primaryKey: ['id'],
        key: () => ['a'],
        policy: new ClosedWorld(),
      });
      await using index = new MemorySnapshotIndex();

      await assert.rejects(
        Array.fromAsync(loose.diff([{ id: 'a', value: row.value }], index)),
        /Snapshot loose records must be losslessly JSON serializable, or bytes/,
      );
    }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: rows that node:sqlite reads, whose prototype is null, diff as the same rows in plain objects do`, async () => {
    const rows = new SnapshotDifferential<Record<string, SQLOutputValue>>({
      name: 'rows',
      primaryKey: ['id'],
      key: (record) => [record.id ?? ''],
      policy: new ClosedWorld(),
    });
    using database = open(':memory:');
    database.exec(
      "CREATE TABLE rows (id TEXT, value TEXT); INSERT INTO rows VALUES ('a', 'Ada'), ('b', 'Grace')",
    );
    const rowsOf = () =>
      database.prepare('SELECT id, value FROM rows ORDER BY id').iterate();
    const store = plainStore();

    const first = await scanned(strategy, rows, rowsOf(), store);
    const plain = await scanned(
      strategy,
      rows,
      [
        { id: 'a', value: 'Ada' },
        { id: 'b', value: 'Grace' },
      ],
      store,
    );
    database.exec("UPDATE rows SET value = 'Grace Hopper' WHERE id = 'b'");
    const changed = await scanned(strategy, rows, rowsOf(), store);

    assert.deepEqual(
      [first, plain, changed],
      [['insert a', 'insert b'], [], ['update b']],
    );
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a key of bytes survives the store: the next scan finds it, and a delete gives it back as bytes`, async () => {
    type Row = { readonly id: Uint8Array | string; readonly value: string };
    const rows = new SnapshotDifferential<Row>({
      name: 'rows',
      primaryKey: ['id'],
      key: (record) => [record.id],
      policy: new ClosedWorld(),
    });
    const store = plainStore();
    const first = await scanned(
      strategy,
      rows,
      [
        { id: new Uint8Array([1, 2]), value: '1' },
        { id: '{"bytes":"AQI"}', value: '1' },
        { id: 'AQI', value: '1' },
      ],
      store,
    );

    const unchanged = await scanned(
      strategy,
      rows,
      [
        { id: Buffer.from([1, 2]), value: '1' },
        { id: '{"bytes":"AQI"}', value: '1' },
        { id: 'AQI', value: '1' },
      ],
      store,
    );
    const vanished = await scanned(strategy, rows, [], store);

    assert.equal(first.length, 3);
    assert.deepEqual(unchanged, []);
    assert.deepEqual(vanished, [
      'AQI',
      '{"bytes":"AQI"}',
      new Uint8Array([1, 2]),
    ]);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a record that holds a bigint diffs by its exact value: the same bigint changes nothing, and the next integer or the number of the same value updates`, async () => {
    type Visit = { readonly id: string; readonly task: unknown };
    const visits = new SnapshotDifferential<Visit>({
      name: 'visits',
      primaryKey: ['id'],
      key: (record) => [record.id],
      policy: new ClosedWorld(),
    });
    const store = plainStore();
    await scanned(
      strategy,
      visits,
      [
        { id: 'same', task: 13399287446400972n },
        { id: 'next', task: 13399287446400972n },
        { id: 'number', task: 5n },
      ],
      store,
    );

    const second = await scanned(
      strategy,
      visits,
      [
        { id: 'same', task: 13399287446400972n },
        { id: 'next', task: 13399287446400973n },
        { id: 'number', task: 5 },
      ],
      store,
    );

    assert.deepEqual(second, ['update next', 'update number']);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a key of bigints survives the store: the next scan finds it, and a delete gives it back as the same bigint, apart from the number and the string of its digits`, async () => {
    type Row = { readonly id: bigint | number | string };
    const rows = new SnapshotDifferential<Row>({
      name: 'rows',
      primaryKey: ['id'],
      key: (record) => [record.id],
      policy: new ClosedWorld(),
    });
    const store = plainStore();
    const first = await scanned(
      strategy,
      rows,
      [{ id: 9223372036854775807n }, { id: 5n }, { id: 5 }, { id: '5' }],
      store,
    );

    const unchanged = await scanned(
      strategy,
      rows,
      [{ id: 9223372036854775807n }, { id: 5n }, { id: 5 }, { id: '5' }],
      store,
    );
    const vanished = await scanned(strategy, rows, [], store);

    assert.equal(first.length, 4);
    assert.deepEqual(unchanged, []);
    assert.deepEqual(
      new Set(vanished),
      new Set([9223372036854775807n, 5n, 5, '5']),
    );
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a scan that lists a key or a group twice, holds a record JSON cannot hold, or reads foreign saved entries fails`, async () => {
    const policy = new ClosedWorld();
    const loose = new SnapshotDifferential<Record<string, unknown>>({
      name: 'loose',
      primaryKey: ['id'],
      key: () => ['a'],
      policy,
    });
    await using twice = await strategy.plain();
    await using bytesTwice = await strategy.plain();
    await using groupTwice = await strategy.grouped();
    await using failedTwice = await strategy.grouped();
    await using failedThenRead = await strategy.grouped();
    await using keptUnknown = await strategy.grouped();
    await using unserializable = await strategy.plain();

    const failures: [AsyncIterable<unknown> | Promise<unknown>, RegExp][] = [
      [
        items(policy).diff(
          [
            { id: 'a', value: '1' },
            { id: 'a', value: '2' },
          ],
          twice,
        ),
        /Snapshot items returned id a twice in one scan/,
      ],
      [
        new SnapshotDifferential<{ readonly id: Uint8Array }>({
          name: 'blobs',
          primaryKey: ['id'],
          key: (record) => [record.id],
          policy,
        }).diff(
          [{ id: new Uint8Array([1, 255]) }, { id: Buffer.from([1, 255]) }],
          bytesTwice,
        ),
        /Snapshot blobs returned id bytes 01ff twice in one scan/,
      ],
      [
        items(policy).diffGroups(
          [group('g', 'v1', []), group('g', 'v1', [])],
          groupTwice,
        ),
        /Snapshot items returned group g twice in one scan/,
      ],
      [
        items(policy).diffGroups(
          [
            { key: 'g', failed: true },
            { key: 'g', failed: true },
          ],
          failedTwice,
        ),
        /Snapshot items returned group g twice in one scan/,
      ],
      [
        items(policy).diffGroups(
          [{ key: 'g', failed: true }, group('g', 'v1', [])],
          failedThenRead,
        ),
        /Snapshot items returned group g twice in one scan/,
      ],
      [
        items(policy).diffGroups([{ key: 'g', kept: true }], keptUnknown),
        /Snapshot items kept group g, which its snapshot does not have/,
      ],
      [
        loose.diff([{ id: 'a', value: undefined }], unserializable),
        /must be losslessly JSON serializable/,
      ],
      [
        strategy.plain({ snapshot: [['["a"]', 1]], listed: [] }),
        /Saved entry \["a"\] of snapshot is not one that a snapshot differential wrote/,
      ],
      [
        strategy.plain({ snapshot: [], listed: [['["a"]', 'yes']] }),
        /Saved entry \["a"\] of listed is not one that a snapshot differential wrote/,
      ],
    ];

    for (const [failure, message] of failures)
      await assert.rejects(
        Symbol.asyncIterator in failure ? Array.fromAsync(failure) : failure,
        message,
      );
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a caller's fingerprint decides what changed, and an update gives the fingerprint that the snapshot saved`, async () => {
    type Row = {
      readonly id: string;
      readonly title: string;
      readonly seen: number;
    };
    const rows = new SnapshotDifferential<Row>({
      name: 'rows',
      primaryKey: ['id'],
      key: (row) => [row.id],
      // The title alone: a change of seen is no change.
      fingerprint: (row) => `title:${row.title}`,
      policy: new ClosedWorld(),
    });
    const run = async (records: Row[], index: SnapshotIndex) => {
      const updates: { id: string; saved: string }[] = [];
      for await (const change of rows.diff(records, index))
        if (change.type === 'update')
          updates.push({
            id: change.record.id,
            saved: change.savedFingerprint,
          });
      return updates;
    };
    await using index = await strategy.plain();
    await run(
      [
        { id: 'a', title: 'Plan', seen: 0 },
        { id: 'b', title: 'Draft', seen: 0 },
      ],
      index,
    );

    const second = await run(
      [
        { id: 'a', title: 'Plan', seen: 1 },
        { id: 'b', title: 'Final', seen: 0 },
      ],
      index,
    );

    assert.deepEqual(second, [{ id: 'b', saved: 'title:Draft' }]);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a group key, a group fingerprint or a record fingerprint that is not well-formed Unicode fails, since a SQLite index saves its text in UTF-8, and a group fingerprint that is not a string fails`, async () => {
    const policy = new ClosedWorld();
    const byValue = new SnapshotDifferential<Item>({
      name: 'items',
      primaryKey: ['id'],
      key: (record) => [record.id],
      fingerprint: (record) => `v${record.value}`,
      policy,
    });
    await using groupKey = await strategy.grouped();
    await using failedKey = await strategy.grouped();
    await using groupFingerprint = await strategy.grouped();
    await using dateFingerprint = await strategy.grouped();
    // A fingerprint as a source in JavaScript can send it, past the type.
    const dated = group('d', 'v1', []);
    Reflect.set(dated, 'fingerprint', new Date(0));
    await using recordFingerprint = await strategy.plain();
    await using groupedRecordFingerprint = await strategy.grouped();

    const failures: [AsyncIterable<unknown>, RegExp][] = [
      [
        items(policy).diffGroups(
          [group('x\uD800', 'v1', []), group('x\uD801', 'v1', [])],
          groupKey,
        ),
        /^TypeError: Snapshot items returned group "x\\ud800", whose key is not well-formed Unicode$/,
      ],
      [
        items(policy).diffGroups([{ key: '\uDC00', failed: true }], failedKey),
        /^TypeError: Snapshot items returned group "\\udc00", whose key is not well-formed Unicode$/,
      ],
      [
        items(policy).diffGroups([group('g', 'f\uD800', [])], groupFingerprint),
        /^TypeError: Snapshot items returned group g with a fingerprint that is not well-formed Unicode$/,
      ],
      [
        items(policy).diffGroups([dated], dateFingerprint),
        /^TypeError: Snapshot items returned group d with a fingerprint that is not a string$/,
      ],
      [
        byValue.diff([{ id: 'a', value: '\uDC00' }], recordFingerprint),
        /^TypeError: Snapshot items gave id a a fingerprint that is not well-formed Unicode$/,
      ],
      [
        byValue.diffGroups(
          [group('g', null, [{ id: 'a', value: '\uDC00' }])],
          groupedRecordFingerprint,
        ),
        /^TypeError: Snapshot items gave id a a fingerprint that is not well-formed Unicode$/,
      ],
    ];

    for (const [failure, message] of failures)
      await assert.rejects(Array.fromAsync(failure), message);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a grouped scan judges the vanished keys in key order, whatever order the store saved them in`, async () => {
    await using index = await strategy.grouped({
      groups: [
        ['one', { fingerprint: 'v1', snapshot: { '["c"]': 'f' } }],
        ['two', { fingerprint: 'v1', snapshot: { '["b"]': 'f' } }],
      ],
      unknown: [['["a"]', { saved: 'f' }]],
      listed: [],
    });

    const scan = await groupChanges(
      items(new ClosedWorld()).diffGroups([], index),
    );

    assert.deepEqual(scan.deleted, ['a', 'b', 'c']);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: an index rejects a saved snapshot that holds one key twice, and takes a listed key twice as listed once`, async () => {
    await assert.rejects(
      strategy.plain({
        snapshot: [
          ['["a"]', 'f1'],
          ['["a"]', 'f2'],
        ],
        listed: [],
      }),
      /^TypeError: Saved entry \["a"\] of snapshot is not one that a snapshot differential wrote$/,
    );
    await using index = await strategy.plain({
      snapshot: [['["a"]', 'f']],
      listed: [
        ['["a"]', true],
        ['["a"]', true],
      ],
    });

    const last = await changes(items(new ClosedWorld()).diff([], index));

    assert.deepEqual(last.deleted, []);
    assert.deepEqual([...last.state.listed.remove], ['["a"]']);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: an index can be disposed of twice, as when a disposable stack and the caller that holds it each dispose of it`, async () => {
    await using plain = await strategy.plain();
    await using grouped = await strategy.grouped();

    await plain[Symbol.asyncDispose]();
    await grouped[Symbol.asyncDispose]();

    await plain[Symbol.asyncDispose]();
    await grouped[Symbol.asyncDispose]();
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a rescan of groups with no fingerprint whose records did not change puts no group, also with an index made from the store, and a record whose expiry alone changed puts its group`, async () => {
    // The fingerprint is the id, so a new value changes only the expiry.
    const pages = new SnapshotDifferential<Item>({
      name: 'items',
      primaryKey: ['id'],
      key: (record) => [record.id],
      fingerprint: (record) => record.id,
      expiresBy: 'value',
      policy: new ClosedWorld(),
    });
    const scan = (expiresBy: string) => [
      group('page', null, [{ id: 'a', value: '2027-01-01T00:00:00.000Z' }]),
      group('other', null, [
        { id: 'b', value: '2027-01-01T00:00:00.000Z' },
        { id: 'c', value: expiresBy },
      ]),
    ];
    const store = groupedStore();
    await using index = await strategy.grouped();
    await groupChanges(
      pages.diffGroups(scan('2027-01-01T00:00:00.000Z'), index),
      store,
    );

    const again = await groupChanges(
      pages.diffGroups(scan('2027-01-01T00:00:00.000Z'), index),
      store,
    );
    await using filled = await strategy.grouped(store);
    const fromStore = await groupChanges(
      pages.diffGroups(scan('2027-01-01T00:00:00.000Z'), filled),
    );
    const expiry = await groupChanges(
      pages.diffGroups(scan('2027-02-01T00:00:00.000Z'), index),
    );

    const nothing = { put: [], remove: [] };
    assert.deepEqual(keysOf(again.state).groups, nothing);
    assert.deepEqual(keysOf(fromStore.state).groups, nothing);
    assert.deepEqual(keysOf(expiry.state).groups, {
      put: ['other'],
      remove: [],
    });
  }),
);

test('MemoryGroupedSnapshotIndex reads its saved snapshot where it lies, so a large snapshot diffs in a heap a few times its size', async (t) => {
  // A mailbox of 50,000 messages with 10 headers each saves about 41 MB of
  // state, one JSON row for each group. The second scan lists every message
  // but the first unchanged and one new message, as a mailbox does between
  // two syncs, in a process whose heap the test caps. The index keeps each
  // group's snapshot where the parsed row holds it, and does not copy it.
  // Each scan runs in a function, since a top-level for await keeps its
  // finished generator, and with it a whole scan.
  const program = `
    import { ClosedWorld, MemoryGroupedSnapshotIndex, SnapshotDifferential } from ${JSON.stringify(import.meta.resolve('./index.ts'))};
    const headers = new SnapshotDifferential({
      name: 'headers',
      primaryKey: ['id'],
      key: (record) => [record.id],
      policy: new ClosedWorld(),
    });
    function* mailbox(first, last) {
      for (let message = first; message <= last; message++)
        yield {
          key: 'message-' + message,
          fingerprint: 'v1',
          *records() {
            for (let header = 0; header < 10; header++)
              yield { id: '<' + message + '.' + header + '@mail.example.com>', value: 'value ' + header + ' of ' + message };
          },
        };
    }
    // The rows a store keeps of the first scan: the JSON of each group put.
    async function saved() {
      await using index = new MemoryGroupedSnapshotIndex();
      for await (const change of headers.diffGroups(mailbox(0, 49_999), index))
        if (change.type === 'finish')
          return new Map([...change.state.groups.put].map(([key, group]) => [key, JSON.stringify(group)]));
    }
    // The groups as the store reads them back, with its rows let go.
    async function groups() {
      const rows = await saved();
      return new Map([...rows].map(([key, row]) => [key, JSON.parse(row)]));
    }
    async function index() {
      return new MemoryGroupedSnapshotIndex({
        groups: await groups(),
        unknown: [],
        listed: [],
      });
    }
    async function changes(index) {
      const counts = { inserts: 0, updates: 0, deletes: 0 };
      for await (const change of headers.diffGroups(mailbox(1, 50_000), index))
        if (change.type === 'insert') counts.inserts++;
        else if (change.type === 'update') counts.updates++;
        else if (change.type === 'delete') counts.deletes++;
      return counts;
    }
    process.stdout.write(JSON.stringify(await changes(await index())));
  `;

  // The test bounds memory, not time: the test's own limit ends the child,
  // so a loaded machine is slower but not wrong (#3476).
  const bounded = await new Command(
    process.execPath,
    ['--max-old-space-size=176', '--input-type=module', '--eval', program],
    { env: process.env, clock: globalThis },
  ).run({ signal: t.signal });
  if (bounded.exitCode !== 0)
    throw new ExitError('the bounded program', bounded);

  assert.deepEqual(JSON.parse(bounded.stdout), {
    inserts: 10,
    updates: 0,
    deletes: 10,
  });
});

test('a grouped scan larger than the heap diffs under SqliteGroupedSnapshotIndex, and runs out of heap under MemoryGroupedSnapshotIndex', async (t) => {
  // A mailbox of 100,000 messages with 10 headers each: a million keys. The
  // store gives the saved groups one at a time, as a cursor does, and the
  // second scan lists every message but the first, unchanged, and one new
  // message. The index is the only place that holds the snapshot, so a heap
  // of 48 MB holds the scan only when the index is on disk: the SQLite index
  // diffs it in 24 MB, and a Set of every key it sees, as the Maps of the
  // differential held before (#7611), does not fit.
  const program = (index: string) => `
    import { ClosedWorld, MemoryGroupedSnapshotIndex, SnapshotDifferential } from ${JSON.stringify(import.meta.resolve('./index.ts'))};
    import { SqliteGroupedSnapshotIndex } from ${JSON.stringify(import.meta.resolve('./sqlite.ts'))};
    const headers = new SnapshotDifferential({
      name: 'headers',
      primaryKey: ['id'],
      key: (record) => [record.id],
      policy: new ClosedWorld(),
    });
    const headerIds = (message) =>
      Array.from({ length: 10 }, (_, header) => '<' + message + '.' + header + '@mail.example.com>');
    function* mailbox(first, last) {
      for (let message = first; message <= last; message++)
        yield {
          key: 'message-' + message,
          fingerprint: 'v1',
          records: () => headerIds(message).map((id) => ({ id, value: 'value of ' + id })),
        };
    }
    // What a store saved of the first scan, one group at a time.
    function* groups() {
      for (let message = 0; message < 100_000; message++)
        yield ['message-' + message, {
          fingerprint: 'v1',
          snapshot: Object.fromEntries(headerIds(message).map((id) => [JSON.stringify([id]), 'f' + id])),
        }];
    }
    const saved = { groups: groups(), unknown: [], listed: [] };
    ${
      index === 'sqlite'
        ? `await using index = new SqliteGroupedSnapshotIndex();
    await index.fill(saved);`
        : 'await using index = new MemoryGroupedSnapshotIndex(saved);'
    }
    const counts = { inserts: 0, updates: 0, deletes: 0, puts: 0, removes: 0 };
    for await (const change of headers.diffGroups(mailbox(1, 100_000), index))
      if (change.type === 'insert') counts.inserts++;
      else if (change.type === 'update') counts.updates++;
      else if (change.type === 'delete') counts.deletes++;
      else {
        for (const _ of change.state.groups.put) counts.puts++;
        for (const _ of change.state.groups.remove) counts.removes++;
      }
    process.stdout.write(JSON.stringify(counts));
  `;
  const run = (index: string) =>
    new Command(
      process.execPath,
      [
        '--max-old-space-size=48',
        '--input-type=module',
        '--eval',
        program(index),
      ],
      { env: process.env, clock: globalThis },
    ).run({ signal: t.signal });

  const onDisk = await run('sqlite');
  const inMemory = await run('memory');

  if (onDisk.exitCode !== 0) throw new ExitError('the SQLite program', onDisk);
  assert.deepEqual(JSON.parse(onDisk.stdout), {
    inserts: 10,
    updates: 0,
    deletes: 10,
    puts: 1,
    removes: 1,
  });
  assert.notEqual(inMemory.exitCode, 0);
  assert.match(inMemory.stderr, /heap/i);
});

test('a scan larger than the heap diffs under SqliteSnapshotIndex, and runs out of heap under MemorySnapshotIndex', async (t) => {
  // A million saved keys, which the store gives one at a time, as a cursor
  // does. The second scan lists the last half of them, unchanged, and half a
  // million new keys, so the diff sees, judges and changes half a million keys
  // each. A heap of 48 MB holds the scan only when the index is on disk, and
  // reads each of those from it one at a time.
  const program = (index: string) => `
    import { ClosedWorld, MemorySnapshotIndex, SnapshotDifferential } from ${JSON.stringify(import.meta.resolve('./index.ts'))};
    import { SqliteSnapshotIndex } from ${JSON.stringify(import.meta.resolve('./sqlite.ts'))};
    const items = new SnapshotDifferential({
      name: 'items',
      primaryKey: ['id'],
      key: (record) => [record.id],
      fingerprint: (record) => 'f' + record.id,
      policy: new ClosedWorld(),
    });
    function* scan(first, last) {
      for (let id = first; id <= last; id++) yield { id: String(id) };
    }
    // What a store saved of the first scan, one key at a time.
    function* snapshot() {
      for (let id = 0; id < 1_000_000; id++)
        yield [JSON.stringify([String(id)]), 'f' + id];
    }
    const saved = { snapshot: snapshot(), listed: [] };
    ${
      index === 'sqlite'
        ? `await using index = new SqliteSnapshotIndex();
    await index.fill(saved);`
        : 'await using index = new MemorySnapshotIndex(saved);'
    }
    const counts = { inserts: 0, updates: 0, deletes: 0, puts: 0, removes: 0 };
    for await (const change of items.diff(scan(500_000, 1_499_999), index))
      if (change.type === 'insert') counts.inserts++;
      else if (change.type === 'update') counts.updates++;
      else if (change.type === 'delete') counts.deletes++;
      else {
        for (const _ of change.state.snapshot.put) counts.puts++;
        for (const _ of change.state.snapshot.remove) counts.removes++;
      }
    process.stdout.write(JSON.stringify(counts));
  `;
  const run = (index: string) =>
    new Command(
      process.execPath,
      [
        '--max-old-space-size=48',
        '--input-type=module',
        '--eval',
        program(index),
      ],
      { env: process.env, clock: globalThis },
    ).run({ signal: t.signal });

  const onDisk = await run('sqlite');
  const inMemory = await run('memory');

  if (onDisk.exitCode !== 0) throw new ExitError('the SQLite program', onDisk);
  assert.deepEqual(JSON.parse(onDisk.stdout), {
    inserts: 500_000,
    updates: 0,
    deletes: 500_000,
    puts: 500_000,
    removes: 500_000,
  });
  assert.notEqual(inMemory.exitCode, 0);
  assert.match(inMemory.stderr, /heap/i);
});

test('a SQLite index writes no named file, so a process killed in the middle of a diff leaves none in its temporary folder', async (t) => {
  // TMPDIR as well as SQLITE_TMPDIR, so a file at a path in os.tmpdir() would
  // stay in the folder too.
  await using folder = await new TemporaryFiles().directory('snapshot-index-');
  const program = `
    import { ClosedWorld, SnapshotDifferential } from ${JSON.stringify(import.meta.resolve('./index.ts'))};
    import { SqliteGroupedSnapshotIndex, SqliteSnapshotIndex } from ${JSON.stringify(import.meta.resolve('./sqlite.ts'))};
    const items = new SnapshotDifferential({
      name: 'items',
      primaryKey: ['id'],
      key: (record) => [record.id],
      policy: new ClosedWorld(),
    });
    const plain = new SqliteSnapshotIndex();
    const grouped = new SqliteGroupedSnapshotIndex();
    await plain.fill({ snapshot: [['["a"]', 'f']], listed: [] });
    await grouped.fill({
      groups: [['one', { fingerprint: 'v1', snapshot: { '["a"]': 'f' } }]],
      unknown: [],
      listed: [],
    });
    for await (const change of items.diff([{ id: 'new' }], plain))
      if (change.type === 'insert') break;
    for await (const change of items.diffGroups([{ key: 'new', fingerprint: null, records: () => [{ id: 'new' }] }], grouped))
      if (change.type === 'insert') process.kill(process.pid, 'SIGKILL');
  `;

  const run = await new Command(
    process.execPath,
    ['--input-type=module', '--eval', program],
    {
      env: { ...process.env, SQLITE_TMPDIR: folder.path, TMPDIR: folder.path },
      clock: globalThis,
    },
  ).run({ signal: t.signal });

  assert.equal(run.signal, 'SIGKILL');
  assert.deepEqual(await readdir(folder.path), []);
});

// A store gives what it saved in an order of its own, such as the hash of
// each key. On 2026-12-17 a fill that wrote each entry into its B-tree as the
// store gave it took about three times the CPU time for a million keys in a
// random order as for the same keys in key order. The keys here are as long
// as the keys of a calendar's events, and the random order sorts them by a
// rank from the Park–Miller generator, the same at each run. Each index fills
// in a process of its own, whose CPU time leaves out the tests that run beside
// it and the time it waits for a core on a busy machine; the best of two fills
// of each order keeps the rest of the noise out of the ratio.
void test.each(
  [
    {
      index: 'SqliteSnapshotIndex',
      saved: `(keys) => ({ snapshot: keys.map((key) => [JSON.stringify([key]), 'f ' + key]), listed: [] })`,
    },
    {
      index: 'SqliteGroupedSnapshotIndex',
      saved: `(keys) => ({
        groups: keys.map((key) => ['group ' + key, { fingerprint: null, snapshot: { [JSON.stringify([key])]: 'f' } }]),
        unknown: [],
        listed: [],
      })`,
    },
  ],
  ({ index, saved }) =>
    test(`${index}: a fill of a million keys in a random order takes less than twice the CPU time of a fill of the same keys in key order`, async (t) => {
      const program = `
        const { ${index} } = await import(${JSON.stringify(import.meta.resolve('./sqlite.ts'))});
        const inOrder = Array.from({ length: 1_000_000 }, (_, i) => 'event ' + String(i).padStart(8, '0') + ' ' + 'x'.repeat(40));
        let seed = 1;
        const random = inOrder
          .map((key) => { seed = (seed * 48_271) % 2_147_483_647; return { key, rank: seed }; })
          .toSorted((a, b) => a.rank - b.rank)
          .map(({ key }) => key);
        const saved = ${saved};
        async function fill(keys) {
          await using index = new ${index}();
          const entries = saved(keys);
          const before = process.cpuUsage();
          await index.fill(entries);
          const { user, system } = process.cpuUsage(before);
          return user + system;
        }
        const times = { inOrder: Infinity, random: Infinity };
        for (let round = 0; round < 2; round++) {
          times.inOrder = Math.min(times.inOrder, await fill(inOrder));
          times.random = Math.min(times.random, await fill(random));
        }
        process.stdout.write(JSON.stringify(times));
      `;

      const run = await new Command(
        process.execPath,
        ['--input-type=module', '--eval', program],
        { env: process.env, clock: globalThis },
      ).run({ signal: t.signal });

      if (run.exitCode !== 0) throw new ExitError(`the ${index} program`, run);
      const times: unknown = JSON.parse(run.stdout);
      assert.ok(isFillTimes(times), run.stdout);
      assert.ok(
        times.random < 2 * times.inOrder,
        `random order ${Math.round(times.random / 1000)} ms of CPU, key order ${Math.round(times.inOrder / 1000)} ms`,
      );
    }),
);

test('a SQLite index fills before its first diff, and a fill that fails leaves it as it was', async () => {
  await using index = new SqliteGroupedSnapshotIndex();
  await using plain = new SqliteSnapshotIndex();
  const valid = savedEntry().valid;

  await assert.rejects(
    index.fill({ ...valid, listed: new Map([['one', 'yes']]) }),
    /Saved entry one of listed is not one that a snapshot differential wrote/,
  );
  await index.fill(valid);
  const last = await groupChanges(
    items(new ClosedWorld()).diffGroups([], index),
  );
  await changes(items(new ClosedWorld()).diff([], plain));

  assert.deepEqual(keysOf(last.state).groups, { put: [], remove: [] });
  assert.deepEqual(last.deleted, ['b']);
  await assert.rejects(
    index.fill(valid),
    /A SqliteGroupedSnapshotIndex fills before its first diff/,
  );
  await assert.rejects(
    plain.fill({ snapshot: [], listed: [] }),
    /A SqliteSnapshotIndex fills before its first diff/,
  );
});

test('a SQLite index gives the changes of a diff until the next diff of the index begins', async () => {
  await using index = new SqliteSnapshotIndex();
  let state: SnapshotChanges | undefined;
  for await (const change of items(new ClosedWorld()).diff(
    [{ id: 'a', value: '1' }],
    index,
  ))
    if (change.type === 'finish') state = change.state;
  if (state === undefined) throw new Error('the diff gave no state');
  const { put } = state.snapshot;
  const before = [...put].map(([key]) => key);

  await changes(
    items(new ClosedWorld()).diff([{ id: 'a', value: '1' }], index),
  );

  assert.deepEqual(before, ['["a"]']);
  assert.throws(
    () => [...put],
    /The changes of a diff are read before the next diff of its index/,
  );
});

// The changes of a diff that yields its state in pieces: for each state, the
// ids inserted, updated and deleted since the state before it, and its
// snapshot changes as commit read them when the state came, as a caller
// commits each state before it reads on.
async function piecesOf<State, Committed>(
  diff: AsyncIterable<SnapshotChange<Item, State>>,
  commit: (state: State) => Committed,
): Promise<(Piece & { state: Committed })[]> {
  const pieces = [];
  let piece = noChanges();
  for await (const change of diff)
    if (change.type === 'insert') piece.inserted.push(change.record.id);
    else if (change.type === 'update') piece.updated.push(change.record.id);
    else if (change.type === 'delete')
      piece.deleted.push(String(change.key.id));
    else {
      pieces.push({ ...piece, state: commit(change.state) });
      piece = noChanges();
    }
  assert.deepEqual(piece, noChanges(), 'a state last');
  return pieces;
}

// The ids of the records that a piece inserted and updated, and of the keys
// it deleted.
type Piece = {
  readonly inserted: string[];
  readonly updated: string[];
  readonly deleted: string[];
};

function noChanges(): Piece {
  return { inserted: [], updated: [], deleted: [] };
}

// What a diff yields before it fails: the id of each insert, and the type of
// each state.
async function beforeFailure(
  diff: AsyncIterable<SnapshotChange<Item, unknown>>,
): Promise<{ yielded: string[]; error: unknown }> {
  const yielded: string[] = [];
  try {
    for await (const change of diff)
      if (change.type === 'insert') yielded.push(change.record.id);
      else if ('state' in change) yielded.push(change.type);
  } catch (error) {
    return { yielded, error };
  }
  return assert.fail('the diff did not fail');
}

// Reads the snapshot changes of a state of diff, and saves them in store.
function commitPlain(store: PlainStore) {
  return (state: SnapshotChanges) => {
    const snapshot = read(state.snapshot);
    const listed = read(state.listed);
    fold(store.snapshot, snapshot);
    fold(store.listed, listed);
    return { snapshot, listed };
  };
}

// Reads the snapshot changes of a state of diffGroups, and saves them in
// store.
function commitGrouped(store: GroupedStore) {
  return (state: GroupedSnapshotChanges) => {
    const groups = read(state.groups);
    const unknown = read(state.unknown);
    const listed = read(state.listed);
    fold(store.groups, groups);
    fold(store.unknown, unknown);
    fold(store.listed, listed);
    return { groups, unknown, listed };
  };
}

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a diff with stateEvery yields a state after every stateEvery changes with the entries of the records before it, and a store that commits each state in order holds what one state at the end gives`, async () => {
    const policy = new ClosedWorld();
    const records = Array.from({ length: 25_000 }, (_, n) => ({
      id: String(n).padStart(5, '0'),
      value: '1',
    }));
    await using whole = await strategy.plain();
    const once = plainStore();
    await changes(items(policy).diff(records, whole), once);
    await using index = await strategy.plain();
    const store = plainStore();

    const pieces = await piecesOf(
      items(policy).diff(records, index, { stateEvery: 10_000 }),
      commitPlain(store),
    );

    assert.deepEqual(
      pieces.map(({ inserted }) => inserted.length),
      [10_000, 10_000, 5_000],
    );
    for (const { inserted, state } of pieces)
      assert.deepEqual(keysOf(state), {
        snapshot: {
          put: inserted.map((id) => JSON.stringify([id])),
          remove: [],
        },
        listed: { put: [], remove: [] },
      });
    assert.equal(entriesOf(store), entriesOf(once));
    const again = await changes(items(policy).diff(records, index));
    await using filled = await strategy.plain(store);
    const filledAgain = await changes(items(policy).diff(records, filled));
    for (const rescan of [again, filledAgain]) {
      assert.deepEqual(
        [rescan.inserted, rescan.updated, rescan.deleted],
        [[], [], []],
      );
      assert.deepEqual(keysOf(rescan.state), {
        snapshot: { put: [], remove: [] },
        listed: { put: [], remove: [] },
      });
    }
  }),
);

// Scans that list a key or a group twice, with a state between the two.
const listedTwice: readonly {
  readonly name: string;
  diff(
    strategy: (typeof strategies)[number],
  ): AsyncIterable<SnapshotChange<Item, unknown>>;
  readonly error: RegExp;
}[] = [
  {
    name: 'a key of a diff',
    diff: async function* (strategy) {
      await using index = await strategy.plain();
      yield* items(new ClosedWorld()).diff(
        [
          { id: 'a', value: '1' },
          { id: 'b', value: '1' },
          { id: 'c', value: '1' },
          { id: 'a', value: '2' },
        ],
        index,
        { stateEvery: 2 },
      );
    },
    error: /Snapshot items returned id a twice in one scan/,
  },
  {
    name: 'a key of a grouped diff',
    diff: async function* (strategy) {
      await using index = await strategy.grouped();
      yield* items(new ClosedWorld()).diffGroups(
        [
          group('one', 'v1', [
            { id: 'a', value: '1' },
            { id: 'b', value: '1' },
          ]),
          group('two', 'v1', [
            { id: 'c', value: '1' },
            { id: 'a', value: '2' },
          ]),
        ],
        index,
        { stateEvery: 2 },
      );
    },
    error: /Snapshot items returned id a twice in one scan/,
  },
  {
    name: 'a group of a grouped diff',
    diff: async function* (strategy) {
      await using index = await strategy.grouped();
      yield* items(new ClosedWorld()).diffGroups(
        [
          group('one', 'v1', [
            { id: 'a', value: '1' },
            { id: 'b', value: '1' },
          ]),
          group('two', 'v1', [{ id: 'c', value: '1' }]),
          group('one', 'v2', [{ id: 'd', value: '1' }]),
        ],
        index,
        { stateEvery: 2 },
      );
    },
    error: /Snapshot items returned group one twice in one scan/,
  },
];

void test.each(
  strategies.flatMap((strategy) =>
    listedTwice.map((scan) => ({ strategy, scan })),
  ),
  ({ strategy, scan }) =>
    test(`${strategy.name}: ${scan.name} listed twice in one scan fails also when a state came between the two`, async () => {
      const { yielded, error } = await beforeFailure(scan.diff(strategy));

      assert.deepEqual(yielded, ['a', 'b', 'flush', 'c']);
      assert.ok(error instanceof TypeError);
      assert.match(error.message, scan.error);
    }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a grouped diff with stateEvery yields its state after the group that reaches stateEvery changes, never inside a group`, async () => {
    const policy = new ClosedWorld();
    await using index = await strategy.grouped();
    const store = groupedStore();

    const pieces = await piecesOf(
      items(policy).diffGroups(
        [
          group('one', 'v1', [
            { id: 'a', value: '1' },
            { id: 'b', value: '1' },
          ]),
          group('two', 'v1', [
            { id: 'c', value: '1' },
            { id: 'd', value: '1' },
            { id: 'e', value: '1' },
          ]),
          group('three', 'v1', [{ id: 'f', value: '1' }]),
        ],
        index,
        { stateEvery: 3 },
      ),
      commitGrouped(store),
    );

    assert.deepEqual(
      pieces.map(({ inserted, state }) => [inserted, keysOf(state)]),
      [
        [
          ['a', 'b', 'c', 'd', 'e'],
          {
            groups: { put: ['one', 'two'], remove: [] },
            unknown: { put: [], remove: [] },
            listed: { put: [], remove: [] },
          },
        ],
        [
          ['f'],
          {
            groups: { put: ['three'], remove: [] },
            unknown: { put: [], remove: [] },
            listed: { put: [], remove: [] },
          },
        ],
      ],
    );
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a diff with stateEvery judges the vanished keys once, after the scan, and only its last state removes them`, async () => {
    const policy = new ClosedWorld();
    await using index = await strategy.plain();
    await changes(
      items(policy).diff(
        ['a', 'b', 'c', 'd'].map((id) => ({ id, value: '1' })),
        index,
      ),
    );

    const pieces = await piecesOf(
      items(policy).diff(
        [
          { id: 'c', value: '2' },
          { id: 'd', value: '2' },
          { id: 'e', value: '1' },
          { id: 'f', value: '1' },
        ],
        index,
        { stateEvery: 2 },
      ),
      commitPlain(plainStore()),
    );

    assert.deepEqual(
      pieces.map(({ inserted, updated, deleted, state }) => [
        inserted,
        updated,
        deleted,
        keysOf(state).snapshot,
      ]),
      [
        [[], ['c', 'd'], [], { put: ['["c"]', '["d"]'], remove: [] }],
        [['e', 'f'], [], [], { put: ['["e"]', '["f"]'], remove: [] }],
        [[], [], ['a', 'b'], { put: [], remove: ['["a"]', '["b"]'] }],
      ],
    );
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a grouped diff with stateEvery keeps a key that vanished from a group it read in unknown with that group until its last state judges it, and drops the unlisted groups only in its last state`, async () => {
    const policy = new ClosedWorld();
    const first = [
      group('one', 'v1', [
        { id: 'a', value: '1' },
        { id: 'b', value: '1' },
      ]),
      group('two', 'v1', [{ id: 'c', value: '1' }]),
      group('three', 'v1', [{ id: 'd', value: '1' }]),
    ];
    const second = [
      group('one', 'v2', [{ id: 'a', value: '2' }]),
      group('four', 'v1', [{ id: 'e', value: '1' }]),
    ];
    await using whole = await strategy.grouped();
    const once = groupedStore();
    await groupChanges(items(policy).diffGroups(first, whole), once);
    await groupChanges(items(policy).diffGroups(second, whole), once);
    await using index = await strategy.grouped();
    const store = groupedStore();
    await groupChanges(items(policy).diffGroups(first, index), store);

    const pieces = await piecesOf(
      items(policy).diffGroups(second, index, { stateEvery: 1 }),
      commitGrouped(store),
    );

    assert.deepEqual(
      pieces.map(({ inserted, updated, deleted, state }) => [
        inserted,
        updated,
        deleted,
        keysOf(state),
      ]),
      [
        [
          [],
          ['a'],
          [],
          {
            groups: { put: ['one'], remove: [] },
            unknown: { put: ['["b"]'], remove: [] },
            listed: { put: [], remove: [] },
          },
        ],
        [
          ['e'],
          [],
          [],
          {
            groups: { put: ['four'], remove: [] },
            unknown: { put: [], remove: [] },
            listed: { put: [], remove: [] },
          },
        ],
        [
          [],
          [],
          ['b', 'c', 'd'],
          {
            groups: { put: [], remove: ['three', 'two'] },
            unknown: { put: [], remove: ['["b"]'] },
            listed: { put: [], remove: [] },
          },
        ],
      ],
    );
    assert.equal(pieces[0]?.state.unknown.put.get('["b"]')?.holder, 'one');
    assert.equal(entriesOf(store), entriesOf(once));
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a diff that stops after a state leaves its index and a store that committed that state, so that a complete scan with that index or with an index filled from the store ends with the store of a scan that did not stop`, async () => {
    const policy = new ClosedWorld();
    const first = ['a', 'b', 'c'].map((id) => ({ id, value: '1' }));
    const second = [
      { id: 'b', value: '2' },
      { id: 'c', value: '2' },
      { id: 'd', value: '1' },
    ];
    await using whole = await strategy.plain();
    const once = plainStore();
    await changes(items(policy).diff(first, whole), once);
    await changes(items(policy).diff(second, whole), once);
    const store = plainStore();
    await using index = await strategy.plain();
    await changes(items(policy).diff(first, index), store);
    const updated: string[] = [];

    for await (const change of items(policy).diff(second, index, {
      stateEvery: 1,
    }))
      if (change.type === 'update') updated.push(change.record.id);
      else if (change.type === 'flush') {
        commitPlain(store)(change.state);
        break;
      }
    const kept = { snapshot: new Map(store.snapshot), listed: new Map() };
    await using filled = await strategy.plain(store);
    const resumed = await changes(items(policy).diff(second, filled), store);
    const goneOn = await changes(items(policy).diff(second, index), kept);

    assert.deepEqual(updated, ['b']);
    for (const [scan, saved] of [
      [resumed, store],
      [goneOn, kept],
    ] as const) {
      assert.deepEqual(
        [scan.inserted, scan.updated, scan.deleted],
        [['d'], ['c'], ['a']],
      );
      assert.equal(entriesOf(saved), entriesOf(once));
    }
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a grouped diff that stops after a state leaves its index and a store that committed that state, also with a record that moved out of a group not read yet, so that a complete scan with that index or with an index filled from the store ends with the store of a scan that did not stop`, async () => {
    const policy = new ClosedWorld();
    const first = [
      group('one', 'v1', [
        { id: 'a', value: '1' },
        { id: 'b', value: '1' },
      ]),
      group('two', 'v1', [
        { id: 'c', value: '1' },
        { id: 'd', value: '1' },
      ]),
    ];
    // c moves out of two, which this scan does not list, into three.
    const second = [
      group('three', 'v1', [{ id: 'c', value: '2' }]),
      group('one', 'v2', [
        { id: 'a', value: '1' },
        { id: 'b', value: '2' },
      ]),
    ];
    await using whole = await strategy.grouped();
    const once = groupedStore();
    await groupChanges(items(policy).diffGroups(first, whole), once);
    await groupChanges(items(policy).diffGroups(second, whole), once);
    const store = groupedStore();
    await using index = await strategy.grouped();
    await groupChanges(items(policy).diffGroups(first, index), store);
    const updated: string[] = [];
    let state;

    for await (const change of items(policy).diffGroups(second, index, {
      stateEvery: 1,
    }))
      if (change.type === 'update') updated.push(change.record.id);
      else if (change.type === 'flush') {
        state = commitGrouped(store)(change.state);
        break;
      }
    const kept = copyOf(store);
    await using filled = await strategy.grouped(store);
    const resumed = await groupChanges(
      items(policy).diffGroups(second, filled),
      store,
    );
    const goneOn = await groupChanges(
      items(policy).diffGroups(second, index),
      kept,
    );

    assert.deepEqual(updated, ['c']);
    if (state === undefined) throw new Error('the diff gave no first state');
    assert.deepEqual(keysOf(state).groups, {
      put: ['three', 'two'],
      remove: [],
    });
    for (const [scan, saved] of [
      [resumed, store],
      [goneOn, kept],
    ] as const) {
      assert.deepEqual(
        [scan.inserted, scan.updated, scan.deleted],
        [[], ['b'], ['d']],
      );
      assert.equal(entriesOf(saved), entriesOf(once));
    }
  }),
);

void test.each([0, -1, 1.5, Number.NaN], (stateEvery) =>
  test(`diff and diffGroups refuse ${stateEvery} as stateEvery, which is not a positive integer`, async () => {
    const error = new TypeError(
      `Snapshot items takes stateEvery as a positive integer, not ${stateEvery}`,
    );
    await using plain = new MemorySnapshotIndex();
    await using grouped = new MemoryGroupedSnapshotIndex();

    await assert.rejects(
      changes(
        items(new ClosedWorld()).diff([{ id: 'a', value: '1' }], plain, {
          stateEvery,
        }),
      ),
      error,
    );
    await assert.rejects(
      groupChanges(
        items(new ClosedWorld()).diffGroups(
          [group('one', 'v1', [{ id: 'a', value: '1' }])],
          grouped,
          { stateEvery },
        ),
      ),
      error,
    );
  }),
);

// The type of each change that a diff yields, in order.
async function typesOf(
  diff: AsyncIterable<SnapshotChange<Item, unknown>>,
): Promise<string[]> {
  return Array.fromAsync(diff, (change) => change.type);
}

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a diff with stateEvery yields each state before its end as a flush, and one finish last`, async () => {
    const policy = new ClosedWorld();
    await using plain = await strategy.plain();
    await using grouped = await strategy.grouped();

    const plainTypes = await typesOf(
      items(policy).diff(
        ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, value: '1' })),
        plain,
        { stateEvery: 2 },
      ),
    );
    const groupedTypes = await typesOf(
      items(policy).diffGroups(
        [
          group('one', 'v1', [
            { id: 'a', value: '1' },
            { id: 'b', value: '1' },
          ]),
          group('two', 'v1', [{ id: 'c', value: '1' }]),
          group('three', 'v1', [
            { id: 'd', value: '1' },
            { id: 'e', value: '1' },
          ]),
        ],
        grouped,
        { stateEvery: 2 },
      ),
    );

    assert.deepEqual(plainTypes, [
      ...['insert', 'insert', 'flush'],
      ...['insert', 'insert', 'flush'],
      ...['insert', 'finish'],
    ]);
    assert.deepEqual(groupedTypes, [
      ...['insert', 'insert', 'flush'],
      ...['insert', 'insert', 'insert', 'flush'],
      'finish',
    ]);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: a diff with no stateEvery yields one state, a finish, after its deletes`, async () => {
    const policy = new ClosedWorld();
    await using plain = await strategy.plain();
    await using grouped = await strategy.grouped();
    await changes(
      items(policy).diff(
        [
          { id: 'a', value: '1' },
          { id: 'b', value: '1' },
        ],
        plain,
      ),
    );
    await groupChanges(
      items(policy).diffGroups(
        [
          group('one', 'v1', [
            { id: 'a', value: '1' },
            { id: 'b', value: '1' },
          ]),
        ],
        grouped,
      ),
    );

    const plainTypes = await typesOf(
      items(policy).diff(
        [
          { id: 'a', value: '2' },
          { id: 'c', value: '1' },
        ],
        plain,
      ),
    );
    const groupedTypes = await typesOf(
      items(policy).diffGroups(
        [
          group('one', 'v2', [{ id: 'a', value: '2' }]),
          group('two', 'v1', [{ id: 'c', value: '1' }]),
        ],
        grouped,
      ),
    );
    const plainRescan = await typesOf(
      items(policy).diff(
        [
          { id: 'a', value: '2' },
          { id: 'c', value: '1' },
        ],
        plain,
      ),
    );

    for (const types of [plainTypes, groupedTypes])
      assert.deepEqual(types, ['update', 'insert', 'delete', 'finish']);
    assert.deepEqual(plainRescan, ['finish']);
  }),
);

void test.each(strategies, (strategy) =>
  test(`${strategy.name}: each part of a scan in parts ends with a finish that saves its listed keys, after a flush for each stateEvery changes`, async () => {
    const policy = new ClosedWorld();
    await using plain = await strategy.plain();
    await using grouped = await strategy.grouped();
    const types: string[] = [];
    const listed: string[][] = [];
    // The type of each change, and the listed keys or groups that each
    // state puts.
    async function part(
      diff: AsyncIterable<
        SnapshotChange<Item, SnapshotChanges | GroupedSnapshotChanges>
      >,
    ): Promise<void> {
      for await (const change of diff) {
        types.push(change.type);
        if ('state' in change)
          listed.push([...read(change.state.listed).put.keys()].sort());
      }
    }

    await part(
      items(policy).diff(
        [
          { id: 'a', value: '1' },
          { id: 'b', value: '1' },
        ],
        plain,
        { continues: true, stateEvery: 1 },
      ),
    );
    await part(
      items(policy).diff([{ id: 'c', value: '1' }], plain, {
        stateEvery: 1,
      }),
    );
    await part(
      items(policy).diffGroups(
        [
          group('one', 'v1', [{ id: 'a', value: '1' }]),
          group('two', 'v1', [{ id: 'b', value: '1' }]),
        ],
        grouped,
        { continues: true, stateEvery: 1 },
      ),
    );
    await part(
      items(policy).diffGroups(
        [group('three', 'v1', [{ id: 'c', value: '1' }])],
        grouped,
        { stateEvery: 1 },
      ),
    );

    assert.deepEqual(types, [
      ...['insert', 'flush', 'insert', 'flush', 'finish'],
      ...['insert', 'flush', 'finish'],
      ...['insert', 'flush', 'insert', 'flush', 'finish'],
      ...['insert', 'flush', 'finish'],
    ]);
    assert.deepEqual(listed, [
      ...[[], [], ['["a"]', '["b"]']],
      ...[[], []],
      ...[[], [], ['one', 'two']],
      ...[[], []],
    ]);
  }),
);

test('a SQLite index gives the changes of a state until its diff yields the next state', async () => {
  await using index = new SqliteSnapshotIndex();
  const states: SnapshotChanges[] = [];
  for await (const change of items(new ClosedWorld()).diff(
    [
      { id: 'a', value: '1' },
      { id: 'b', value: '1' },
    ],
    index,
    { stateEvery: 1 },
  ))
    if ('state' in change) states.push(change.state);
  const [earlier] = states;
  const last = states.at(-1);
  if (earlier === undefined || last === undefined)
    throw new Error('the diff gave no states');

  assert.equal(states.length, 3);
  assert.throws(
    () => [...earlier.snapshot.put],
    /The changes of a state are read before the next state of its diff/,
  );
  assert.deepEqual([...last.snapshot.put], []);
});
