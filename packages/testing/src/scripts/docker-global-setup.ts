/**
 * The Docker global setup and teardown for `node --test
 * --test-global-setup=<file>`, where the file re-exports both functions. The
 * setup starts one run: its test processes tie what they create to the run
 * (see readRunId), and the teardown removes it after they exit.
 * A run that was killed before it could is removed by a later run on the same
 * engine, from any project of this user.
 */
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { rmSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { extname, join } from 'node:path';
import { Worker } from 'node:worker_threads';

import { Docker, type SshHost, parseHost } from '@zukhruf/docker';

import { DockerHost, SERVER_ALIVE } from '../docker/host.ts';
import {
  type Run,
  TEST_RUN_DIRECTORY,
  TEST_RUN_ID,
  runSocketFolder,
} from '../docker/run-records.ts';
import type {
  RunConnectionData,
  RunConnectionReady,
} from './run-connection.ts';

// The thread's module beside this one: `.ts` when Node runs the source, `.js`
// when it runs the build.
const connectionThread = new URL(
  `./run-connection${extname(import.meta.filename)}`,
  import.meta.url,
);

const codeOf = (error: unknown): unknown =>
  Error.isError(error) && 'code' in error ? error.code : undefined;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return codeOf(error) !== 'ESRCH';
  }
}

async function readRunFile(directory: string): Promise<Run | undefined> {
  try {
    return JSON.parse(await readFile(join(directory, 'run.json'), 'utf8'));
  } catch {
    // Its global setup may still be writing it, or another one just claimed it.
    return undefined;
  }
}

/**
 * Removes what dead runs on this engine left on this machine: the folder of
 * the run's sockets, and then the run's records. It makes no engine call: the
 * reaper of a run removes its engine objects (ADR 0025).
 */
async function recover(root: string, endpoint: string): Promise<void> {
  for (const name of await readdir(root)) {
    // A claim names its runner: while it lives, the run is being recovered.
    const claimant = /^recovering-(\d+)-/.exec(name)?.[1];
    if (claimant !== undefined && alive(Number(claimant))) continue;
    const directory = join(root, name);
    const previous = await readRunFile(directory);
    if (!previous || previous.endpoint !== endpoint || alive(previous.pid))
      continue;
    // Runners start in parallel; the rename lets exactly one recover a run.
    const claimed = join(root, `recovering-${process.pid}-${randomUUID()}`);
    try {
      await rename(directory, claimed);
    } catch (error) {
      if (codeOf(error) === 'ENOENT') continue;
      throw error;
    }
    try {
      rmSync(runSocketFolder(previous.id), { recursive: true, force: true });
      rmSync(claimed, { recursive: true, force: true });
    } catch (error) {
      throw new Error(
        `Could not recover Docker test resources. Retained ownership record: ${claimed}`,
        { cause: error },
      );
    }
  }
}

export async function globalSetup(): Promise<void> {
  // The XDG Base Directory specification: an unset or empty XDG_STATE_HOME
  // means ~/.local/state.
  const root = join(
    process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'),
    'zukhruf-testing',
    'docker-runs',
  );
  await mkdir(root, { recursive: true });
  // The context store names the engine without a call to it.
  const current = (await Docker.contexts({ environment: process.env })).find(
    (context) => context.current,
  );
  if (!current) throw new Error('Docker selects no context');
  // Refuses an engine that the tests do not support.
  const { endpoint } = new DockerHost(current.host, {
    environment: process.env,
  });
  await recover(root, endpoint);

  const run: Run = { id: randomUUID(), endpoint, pid: process.pid };
  const directory = join(root, run.id);
  await mkdir(directory);
  const pending = join(directory, 'run.pending.json');
  await writeFile(pending, JSON.stringify(run));
  await rename(pending, join(directory, 'run.json'));

  const engine = parseHost(endpoint);
  process.env.DOCKER_HOST =
    engine.kind === 'ssh'
      ? closedByTeardown.use(await RunConnection.open(run, engine)).dockerHost
      : endpoint;
  process.env[TEST_RUN_ID] = run.id;
  process.env[TEST_RUN_DIRECTORY] = directory;
  delete process.env.DOCKER_CONTEXT;
}

/** The run's SSH connection, for a run on an ssh:// engine. A stack disposes once, and Node calls the global teardown twice: only the first call closes it. */
const closedByTeardown = new DisposableStack();

/**
 * The SSH connection of a run on an ssh:// engine, served to its test
 * processes by a worker thread (ADR 0024). The thread does not keep the
 * runner alive.
 */
class RunConnection implements Disposable {
  readonly dockerHost: string;
  readonly #worker: Worker;
  readonly #closed: Int32Array<SharedArrayBuffer>;

  private constructor(
    dockerHost: string,
    worker: Worker,
    closed: Int32Array<SharedArrayBuffer>,
  ) {
    this.dockerHost = dockerHost;
    this.#worker = worker;
    this.#closed = closed;
  }

  /** Resolves once the thread serves the connection, or rejects with the error that ended the thread. */
  static async open(run: Run, engine: SshHost): Promise<RunConnection> {
    const closed = new Int32Array(new SharedArrayBuffer(4));
    const worker = new Worker(connectionThread, {
      workerData: { run, engine, closed } satisfies RunConnectionData,
    });
    const { dockerHost }: RunConnectionReady = (
      await once(worker, 'message')
    )[0];
    worker.unref();
    return new RunConnection(dockerHost, worker, closed);
  }

  /**
   * Blocks the calling thread while the worker thread sends the SSH
   * disconnect and reads the connection to its end, so the connection ends
   * with a FIN while the runner lives, not with a reset at its exit. A
   * server that stopped answering gets the ServerAlive bound of SSH_FLAGS,
   * the time the connection would wait for it anyway.
   */
  [Symbol.dispose](): void {
    this.#worker.postMessage('close');
    Atomics.wait(
      this.#closed,
      0,
      0,
      SERVER_ALIVE.interval * SERVER_ALIVE.countMax * 1000,
    );
  }
}

/**
 * Synchronous: under `--test-force-exit`, Node does not await the global
 * teardown before it exits (internal/test_runner/test, `harness.teardown()`
 * and then `process.exit()`), so it blocks while the worker thread closes
 * the run's SSH connection. Node calls it twice, from the end of the runner
 * and from the end of its root test (internal/test_runner/runner and test),
 * and only the first call closes. It makes no engine call: the reaper of the
 * run removes the run's engine objects after its last test process (ADR
 * 0020).
 */
export function globalTeardown(): void {
  const id = process.env[TEST_RUN_ID];
  const directory = process.env[TEST_RUN_DIRECTORY];
  if (!id || !directory)
    throw new Error(
      `The Docker global teardown runs after its global setup, which sets ${TEST_RUN_ID} and ${TEST_RUN_DIRECTORY}`,
    );
  closedByTeardown.dispose();
  try {
    rmSync(runSocketFolder(id), { recursive: true, force: true });
    rmSync(directory, { recursive: true, force: true });
  } catch (error) {
    // Node sets exit code 1 for a teardown that throws, but prints nothing.
    console.error(
      `Docker test cleanup failed; retained ownership record for retry: ${directory}`,
      error,
    );
    process.exitCode = 1;
  }
}
