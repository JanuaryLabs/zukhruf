import { parentPort } from 'node:worker_threads';

import { ConnectionSupervisor, ParentPortConnection } from '@zukhruf/rpc';

import type { FifoLockStore } from '../../mutex/lock-store.ts';
import { DelegatingLockStore } from '../remote/delegating-lock-store.ts';
import { type LockRequest, lockChannel } from '../remote/protocol.ts';
import { RemoteLockClient } from '../remote/remote-lock-client.ts';

/**
 * The worker-thread side of `ThreadLockCoordinator`: asks the thread that
 * started this worker for keys, through the worker's message port.
 */
export class ThreadStore extends DelegatingLockStore implements FifoLockStore {
  /** The coordinator puts each acquire in the line of its key as it arrives, so waiters are served first come (ADR 0041). */
  readonly order = 'first-come';
  constructor() {
    if (!parentPort) {
      throw new Error(
        'ThreadStore runs in a worker thread; use ThreadLockCoordinator in the thread that starts the workers.',
      );
    }
    super(
      new RemoteLockClient(
        new ConnectionSupervisor(
          new ParentPortConnection<LockRequest>(parentPort, lockChannel),
        ),
      ),
    );
  }
}
