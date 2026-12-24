import { readdirSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import type { Journal } from './journal.ts';
import { WriteAheadLog, type WriteAheadLogOptions } from './write-ahead-log.ts';

// The native libraries are at the package root, so this file finds them from
// src/ in the tests and from dist/ in the package (ADR 0006).
const lib = new URL('../lib/', import.meta.url);
const suffixes: Partial<Record<NodeJS.Platform, string>> = {
  darwin: 'dylib',
  linux: 'so',
  win32: 'dll',
};

/**
 * A write-ahead log whose -wal and -shm files stay after the last connection
 * closes, for readers that cannot write the folder (ADR 0003).
 */
export class PersistentWriteAheadLog implements Journal {
  readonly #log: WriteAheadLog;

  constructor(options: WriteAheadLogOptions = {}) {
    this.#log = new WriteAheadLog(options);
  }

  apply(database: DatabaseSync): void {
    const platform = `${process.platform}-${process.arch}`;
    const library = new URL(
      `${platform}/persist_wal.${String(suffixes[process.platform])}`,
      lib,
    );
    try {
      database.loadExtension(fileURLToPath(library));
    } catch (cause) {
      if (
        !Error.isError(cause) ||
        !('code' in cause) ||
        cause.code !== 'ERR_LOAD_SQLITE_EXTENSION'
      )
        throw cause;
      let platforms: string[];
      try {
        platforms = readdirSync(lib);
      } catch (error) {
        if (
          !Error.isError(error) ||
          !('code' in error) ||
          error.code !== 'ENOENT'
        )
          throw error;
        platforms = [];
      }
      if (platforms.includes(platform)) throw cause;
      throw new Error(
        `@zukhruf/sqlite-open has no native library for ${platform}. ${platforms.length === 0 ? 'It has none.' : `It has one for ${platforms.join(', ')}.`}`,
        { cause },
      );
    }
    this.#log.apply(database);
  }
}
