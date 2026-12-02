import { TemporaryFiles } from '@zukhruf/fs';

import type { LockStore } from '../../mutex/lock-store.ts';
import {
  type Fixture,
  type Host,
  type OnDisk,
  type StoreModule,
  type Subject,
  sharesWithProcesses,
  sharesWithThreads,
} from '../contract/subject.ts';

/** A scratch directory as the fixture: its path is the location. */
export async function directoryFixture(): Promise<Fixture> {
  const directory = await new TemporaryFiles().directory('mutex-test-');
  return {
    location: directory.path,
    [Symbol.asyncDispose]: () => directory[Symbol.asyncDispose](),
  };
}

const isAsyncDisposable = (value: object): value is AsyncDisposable =>
  Symbol.asyncDispose in value &&
  typeof value[Symbol.asyncDispose] === 'function';

/**
 * A host lock store that each process and thread builds the same way over
 * one directory, with nothing to admit. `module` names the export that builds
 * it from a directory.
 */
export function sharedByDirectory<S extends LockStore>(
  name: string,
  create: (directory: string) => S,
  module: StoreModule,
  latency: { grantLatency: number },
) {
  const open = (directory: string): Host<S> => {
    const store = create(directory);
    return {
      store,
      async [Symbol.asyncDispose]() {
        if (isAsyncDisposable(store)) await store[Symbol.asyncDispose]();
      },
    };
  };
  const subject: Subject<Host<S>> = {
    name,
    fixture: directoryFixture,
    open: async (directory) => open(directory),
    process: { module, admit() {} },
    ...latency,
  };
  const disk: OnDisk<Host<S>> = { openIn: open };
  return {
    subject,
    sharing: sharesWithProcesses(subject.process),
    threadSharing: sharesWithThreads<Host<S>>({ module, admit() {} }),
    disk,
  };
}
