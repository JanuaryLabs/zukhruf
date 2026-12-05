import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Set by the global setup for the run's test processes: the run's id. */
export const TEST_RUN_ID = 'ZUKHRUF_TESTING_RUN_ID';
/** Set by the global setup for its own global teardown: the run's records. */
export const TEST_RUN_DIRECTORY = 'ZUKHRUF_TESTING_RUN_DIR';
/** The label that ties a container or volume to the run that created it. */
export const TEST_RUN_LABEL = 'dev.zukhruf.testing.run';

/** What the global setup writes to run.json in the run's directory. */
export interface Run {
  id: string;
  /** The engine of the run, as the context selected it: an ssh:// engine keeps its ssh:// endpoint, although its test processes reach it at the run's docker.sock. */
  endpoint: string;
  pid: number;
}

/** The run of this process when no global setup started it: each such test process is a run of its own (ADR 0048). */
const ownRun = randomUUID();

/**
 * The id of the run of this process: the run of the global setup that
 * started it, from the environment the host passes (`process.env`), else the
 * process's own run. Every testbed and fixture of the process gets the same
 * id, so the process holds one reaper on each engine.
 */
export const readRunId = (
  environment: Readonly<Record<string, string | undefined>>,
): string => environment[TEST_RUN_ID] || ownRun;

/** The name prefix of a host directory that a run's test process created. */
export const directoryPrefix = (id: string): string => `zukhruf-testing-${id}-`;

/**
 * The folder of the engine's host that holds the host directories: /tmp on
 * the host of an SSH engine, else the temporary folder of this machine. The
 * reaper of a run mounts it and removes the run's directories there.
 */
export const directoryParent = (endpoint: string): string =>
  endpoint.startsWith('ssh://') ? '/tmp' : tmpdir();

/**
 * The folder of the run's SSH connection on an ssh:// engine (ADR 0024): its
 * sockets and the endpoint that they reach. A Unix socket path must fit
 * sun_path (103 characters on macOS), which a path in the run's directory
 * does not, so the folder is in /tmp, as ssh-agent keeps its socket. On
 * Windows, the sockets are named pipes and the folder holds the endpoint.
 */
export const runSocketFolder = (id: string): string =>
  process.platform === 'win32'
    ? join(tmpdir(), `zukhruf-testing-${id}`)
    : `/tmp/zukhruf-testing-${id}`;

/**
 * The files of the run's SSH connection: the Engine API at `docker`, the
 * control master at `master`, the engine's ssh:// endpoint in `endpoint`, and
 * in `hostname` the HostName that OpenSSH gave the connection for the engine
 * host, whose address publishes the ports (ADR 0049).
 */
export function runSockets(id: string): {
  docker: string;
  master: string;
  endpoint: string;
  hostname: string;
} {
  const folder = runSocketFolder(id);
  const endpoint = join(folder, 'endpoint');
  const hostname = join(folder, 'hostname');
  if (process.platform === 'win32')
    return {
      docker: `\\\\.\\pipe\\zukhruf-testing-${id}-docker`,
      master: `\\\\.\\pipe\\zukhruf-testing-${id}-ssh`,
      endpoint,
      hostname,
    };
  return {
    docker: join(folder, 'docker.sock'),
    master: join(folder, 'ssh.sock'),
    endpoint,
    hostname,
  };
}

/** The DOCKER_HOST of the test processes of a run on an ssh:// engine: the run's docker.sock. */
export function runDockerHost(id: string): string {
  const { docker } = runSockets(id);
  return process.platform === 'win32'
    ? `npipe://${docker.replaceAll('\\', '/')}`
    : `unix://${docker}`;
}

/**
 * The run's SSH connection that `host` names, when it is the docker.sock of a
 * run on an ssh:// engine: the endpoint and the HostName of the engine host
 * that its global setup wrote beside the sockets, and its control master. A
 * process finds the connection from DOCKER_HOST alone, so a child process
 * with the ids of another run, and with no PATH to run ssh, still reaches the
 * engine host through it.
 */
export async function servedConnection(
  host: string,
): Promise<{ endpoint: string; master: string; hostname: string } | undefined> {
  const id = /zukhruf-testing-([\da-f-]{36})/.exec(host)?.[1];
  if (id === undefined || host !== runDockerHost(id)) return undefined;
  const { endpoint, master, hostname } = runSockets(id);
  return {
    endpoint: await readFile(endpoint, 'utf8'),
    master,
    hostname: await readFile(hostname, 'utf8'),
  };
}
