import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';

/** The label that ties a container or volume to the run that created it. */
export const TEST_RUN_LABEL = 'dev.zukhruf.testing.run';

/**
 * The id of the run of this process: each test process is a run of its own
 * (ADR 0048). Every testbed and fixture of the process gets it, so the
 * process holds one reaper on each engine.
 */
export const runId = randomUUID();

/** The name prefix of a host directory that a run's test process created. */
export const directoryPrefix = (id: string): string => `zukhruf-testing-${id}-`;

/**
 * The folder of the engine's host that holds the host directories: /tmp on
 * the host of an SSH engine, else the temporary folder of this machine. The
 * reaper of a run mounts it and removes the run's directories there.
 */
export const directoryParent = (endpoint: string): string =>
  endpoint.startsWith('ssh://') ? '/tmp' : tmpdir();
