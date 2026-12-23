import type { ChildProcess } from 'node:child_process';
import type { TestContext } from 'node:test';
import type { Worker } from 'node:worker_threads';

import type { Clock } from '@zukhruf/async';

import type { LockStore } from '../../mutex/lock-store.ts';

/** The xUnit test fixture of a lock store: what each store over it shares. */
export interface Fixture extends AsyncDisposable {
  /** Where the stores of this fixture are opened; a child or a thread gets it as text. */
  readonly location: string;
}

/** A lock store open in this thread. */
export interface Host<S extends LockStore = LockStore> extends AsyncDisposable {
  readonly store: S;
}

/** A module that a new process or thread imports to build its store. */
export interface StoreModule {
  readonly url: URL;
  /** The name of an export `(location: string) => LockStore | Promise<LockStore>`. */
  readonly export: string;
}

/** How a new Node process builds the store for an app of its own, and how the host lets that process in. */
export interface ProcessSide<H extends Host> {
  readonly module: StoreModule;
  /** Joins `child` to `host` before the child asks for a key. */
  admit(host: H, child: ChildProcess): void;
}

/** A lock store as the lock-store contract drives it. */
export interface Subject<H extends Host = Host> {
  /** The class name, in the title of each suite. */
  readonly name: string;
  /**
   * The backlog item while each suite of this store is a todo: its tests run
   * and report, but their failures do not fail the run, until that item's fix
   * removes the mark.
   */
  readonly todo?: `#${number}`;
  /** Makes a new fixture; a server-backed one finds its Docker engine through `environment`. */
  fixture(environment: NodeJS.ProcessEnv): Promise<Fixture>;
  /** Opens a store over `location`. */
  open(location: string): Promise<H>;
  readonly process: ProcessSide<H>;
  /** Milliseconds: the usual time of one grant. It sizes the rounds of a test that repeats a try (`roundsFor`); it is never a time limit. */
  readonly grantLatency: number;
  /**
   * Milliseconds after its last renewal at which a holder loses its key, in a
   * store whose lease ends on the server's clock. Such a store cannot tell a
   * dead holder from a frozen one. In every other store the key of a dead
   * holder is free at its end, and a frozen holder keeps its key.
   */
  readonly leaseDuration?: number;
}

const shares = Symbol('shares');

/** A process side whose child shares locks with its host over one fixture. */
export interface SharedByProcesses<H extends Host> extends ProcessSide<H> {
  readonly [shares]: 'processes';
}

/** How a worker thread builds a store that shares locks with its host, and how the host lets the worker in. */
export interface SharedByThreads<H extends Host> {
  readonly module: StoreModule;
  /** Joins `worker` to `host` before the worker asks for a key. */
  admit(host: H, worker: Worker): void;
  readonly [shares]: 'threads';
}

/** The lock directory of a host lock store: the location of each fixture is that directory. */
export interface OnDisk<H extends Host> {
  /** Opens a store over `directory`, which may not exist yet. */
  openIn(directory: string): H;
}

/** Declares that the child of `side` shares locks with its host. */
export function sharesWithProcesses<H extends Host>(
  side: ProcessSide<H>,
): SharedByProcesses<H> {
  return { ...side, [shares]: 'processes' };
}

/** Declares that a worker thread built from `side` shares locks with its host. */
export function sharesWithThreads<H extends Host>(side: {
  module: StoreModule;
  admit(host: H, worker: Worker): void;
}): SharedByThreads<H> {
  return { ...side, [shares]: 'threads' };
}

/** The fixture of a store that keeps its locks in the memory of its own process or thread. */
export async function inMemory(): Promise<Fixture> {
  return { location: '', async [Symbol.asyncDispose]() {} };
}

/** A store whose locks live on a session of a server, behind a TCP proxy. */
export interface Partitioned extends AsyncDisposable {
  readonly store: LockStore;
  /** Stops forwarding in both directions and closes no socket: the network stopped without a reset. */
  partition(): void;
}

/** A store that beats a heartbeat to its server, and can be cut off from it. */
export interface Partitionable {
  /** The heartbeat interval of each store that `partitionable` opens. */
  readonly heartbeatInterval: number;
  /**
   * Milliseconds after the grant at which a holder that hears nothing more
   * from its server loses its lease: two heartbeat intervals for a store
   * whose lock lives on its session or its claim, the lease duration for a
   * store whose lease ends on the server's clock.
   */
  readonly lostAfter: number;
  /** A store over `location` that reaches its server through a proxy and beats on `clock`. */
  partitionable(location: string, clock: Clock): Promise<Partitioned>;
  /** Why its proxy cannot reach the server that this process selects, the skip of its tests; false when it can. */
  readonly unavailable: string | false;
}

/** A store whose holder's session the server administrator can end. */
export interface Watched extends AsyncDisposable {
  readonly store: LockStore;
  /** Ends, from another session, the session that holds the lease. */
  killHolder(): Promise<void>;
}

/** A store over one session that hides the end of its connection and connects again. */
export interface Reconnecting extends AsyncDisposable {
  readonly store: LockStore;
  /**
   * Ends the session's connection from another session, and resolves once
   * the server no longer lists that connection: a server marks a connection
   * killed at once, and ends it, with what it holds, a moment later (#3053).
   */
  kill(signal: AbortSignal): Promise<void>;
  /** Resolves when the new connection is up. */
  readonly reconnected: Promise<void>;
  /** Lets the queries on the new connection run. */
  resume(): void;
  /** Asks the server from another session which connection holds `key`, once the new connection is up. */
  holderOf(key: string): Promise<ReconnectHolder>;
}

/** The connections of a silent reconnect, and the connection that the server reports as the holder of a key. */
export interface ReconnectHolder {
  /** The id of the connection that the server ended. */
  readonly killed: number;
  /** The id of the new connection. */
  readonly reconnected: number;
  /** The id of the connection that holds the key, or `undefined` for a free key. */
  readonly holder: number | undefined;
}

/** What the session tests reach on the server of a session lock store. */
export interface SessionControl {
  /** A store over `location` with heartbeat `heartbeatInterval`, whose holder's session can be ended. */
  watched(location: string, heartbeatInterval: number): Promise<Watched>;
  /** A store over `location` with heartbeat `heartbeatInterval` whose one session reconnects silently. */
  silentlyReconnecting(
    location: string,
    heartbeatInterval: number,
  ): Promise<Reconnecting>;
  /** Resolves once a session of the database at `location` waits in the server's lock queue. */
  untilASessionWaits(t: TestContext, location: string): Promise<void>;
}

/** A store over a pool of sessions. */
export interface Pooled extends AsyncDisposable {
  readonly store: LockStore;
  /** Borrows the next session of the pool and tells whether it still holds a lock. */
  nextBorrowerHoldsALock(): Promise<boolean>;
}

/** A session lock store whose sessions go back to a pool after a release. */
export interface PoolControl {
  /** A store over a pool of at most `size` sessions to the database at `location`. */
  pooled(location: string, size: number): Promise<Pooled>;
}
