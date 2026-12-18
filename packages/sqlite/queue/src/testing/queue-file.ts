import type { DatabaseSync } from 'node:sqlite';

import { WriteAheadLog, open } from '@zukhruf/sqlite-open';

// A connection to a queue file as the README tells a host to open one: each
// commit synced (ADR 0005), then busy_timeout 0, so a write that meets the
// lock of another process waits off the thread (ADR 0009).
export function openQueueFile(path: string): DatabaseSync {
  const connection = open(path, {
    journal: new WriteAheadLog({ synchronous: 'full' }),
  });
  connection.exec('PRAGMA busy_timeout = 0');
  return connection;
}
