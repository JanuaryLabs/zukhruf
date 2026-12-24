// The types of the package that the declarations of every lock store use: each
// store entry exports them, so a host that imports one entry can name them.
export type { LockHandle } from '../mutex/lease.ts';
export type { AcquireOptions, LockStore } from '../mutex/lock-store.ts';
