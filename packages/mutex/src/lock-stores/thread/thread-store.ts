import { parentPort } from 'node:worker_threads';

import { ConnectionSupervisor, ParentPortConnection } from '@zukhruf/rpc';

import { DelegatingLockStore } from '../remote/delegating-lock-store.ts';
import { type LockRequest, lockChannel } from '../remote/protocol.ts';
import { RemoteLockClient } from '../remote/remote-lock-client.ts';

/**
 * The worker-thread side of `ThreadLockCoordinator`: asks the thread that
 * started this worker for keys, through the worker's message port.
 */
export class ThreadStore extends DelegatingLockStore {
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
