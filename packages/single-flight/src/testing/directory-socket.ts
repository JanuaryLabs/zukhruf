import { hash } from 'node:crypto';
import { realpathSync } from 'node:fs';

import { PipeEndpoint } from '@zukhruf/pipes';

/**
 * Where every process that uses a single flight on `directory` meets its
 * coordinator: the first 32 hex digits of the SHA-256 of the real path of the
 * directory, a plain name that `@zukhruf/pipes` puts in its folder. The name
 * is part of the wire, so it is spelled out here and not imported from
 * `SingleFlight`. The directory must exist.
 */
export const directorySocket = (directory: string) =>
  new PipeEndpoint(
    hash('sha256', realpathSync.native(directory)).slice(0, 32),
    { prefix: 'zukhruf-single-flight' },
  );
