// `run.ts` loads this into the test process with `--import`, and Node passes
// it on to the process of each test file (ADR 0026). Every importer of
// `node:test` but the stand-in itself gets `concurrent-node-test`: ES modules,
// `require()` and TypeScript files alike.
//
// First the process of a test file waits for a permit of the machine, which
// its run lends it over a pipe (ADR 0030, #6828): at most
// os.availableParallelism() test files run at once across every run of the
// machine. The wait ends before the file declares a test, so no test timer
// runs during it. The file holds the permit until its process ends. A process
// that a test starts runs on that permit: it inherits the holder, so a nested
// run never waits for a permit that its own test file holds.
//
// The process of a test file whose tests have all ended, but that a handle
// keeps alive, fails 10 s later and ends, so its permit comes back (#7597).
//
// It imports only node: modules. A test process resolves a package of the
// workspace to its dist, which a run where every project is affected may not
// have built yet.
import { subscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { appendFileSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { connect } from 'node:net';
import { extname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

const holder = 'ZUKHRUF_TEST_PERMIT_HOLDER';
// By its path from the project root, where the run starts it.
const testFile = relative(process.cwd(), process.argv[1] ?? '');
const run = process.env.ZUKHRUF_TEST_PERMIT_PIPE;

// Node sets NODE_TEST_CONTEXT in the process of each test file, not in the
// process that starts them. `waited` is the milliseconds that the process
// waited for its permit: none when it asked for none.
const waited =
  process.env.NODE_TEST_CONTEXT !== undefined &&
  process.env[holder] === undefined &&
  run !== undefined
    ? await takePermit(run)
    : 0;

async function takePermit(path: string): Promise<number> {
  const asked = performance.now();
  const permit = connect({ path });
  await once(permit, 'connect');
  // The run knows by it how many permits the file needs.
  permit.write(`${testFile}\n`);
  await new Promise<void>((resolve, reject) => {
    permit.once('data', () => resolve());
    permit.once('close', () =>
      reject(
        new Error(
          'The test runner ended the pipe of its permits before it lent this test file one.',
        ),
      ),
    );
  });
  const granted = performance.now();
  // The run ends after its files, so the pipe never keeps this process alive;
  // an error of a run that ended first changes nothing for the tests.
  permit.on('error', () => {});
  permit.unref();
  process.env[holder] = String(process.pid);
  return granted - asked;
}

// Node ends the process of a test file only when no ref'd handle is left
// (Node v26.14.0, lib/internal/test_runner/harness.js:299, `beforeExit`), so
// a handle that a test leaves open keeps the process, and its permit, alive
// with no limit. --test-force-exit would end it, but it hides the leak and
// skips `finally` blocks (#6631, #7229). The root test of the file, named
// `<root>` (harness.js:104), publishes `tracing:node.test:end` each time every
// test it knows has ended (doc/api/test.md, "Test instrumentation and
// OpenTelemetry"; test.js:1498), and a test that starts after it, as one of a
// top-level `await` does, cancels the deadline. 10 s is Vitest's
// teardownTimeout, its wait for a close at shutdown.
if (process.env.NODE_TEST_CONTEXT !== undefined) {
  const grace = 10_000;
  // The preload is the entry of the test process, so its clock is globalThis.
  const clock = globalThis;
  const deadlines = new Set<NodeJS.Timeout>();
  const cancel = () => {
    for (const deadline of deadlines) clock.clearTimeout(deadline);
    deadlines.clear();
  };
  subscribe('tracing:node.test:start', cancel);
  subscribe('tracing:node.test:end', (message) => {
    if (
      typeof message !== 'object' ||
      message === null ||
      !('name' in message) ||
      message.name !== '<root>'
    ) {
      return;
    }
    cancel();
    // An unref'd timer still fires while a ref'd handle keeps the loop alive.
    deadlines.add(
      clock
        .setTimeout(() => {
          process.stderr.write(
            `its tests ended ${grace / 1000} s ago, but its process stays alive on these open handles: ${process.getActiveResourcesInfo().join(', ')}. A test must close what it opens.\n`,
            () => process.exit(1),
          );
        }, grace)
        .unref(),
    );
  });
}

// On Linux, the run names a file in ZUKHRUF_TEST_CPU, and
// the process of each test file adds one line to it at its exit: the file, and
// the CPU seconds of the process and of every child and grandchild it waited
// for, which child_process does for each process it starts. /proc/self/stat
// counts them in fields 14 to 17 (utime, stime, cutime, cstime; proc(5)) in
// clock ticks, which Linux reports to user space at 100 a second (USER_HZ).
// A process that a test starts does not write a line of its own: its CPU is
// in the line of its test file.
//
// A container is a child of the Docker engine and not of the test, so the
// kernel does not count it here. What starts a container of its own for a test
// publishes `{ cpuSeconds }` on `testrig:container:usage` before it removes the
// container, as @testrig/containers does, and the line adds it (#11112).
//
// The line also holds `wall`, the seconds the process ran less its wait for a
// permit: from its start to its exit, which holds its start-up and the loading
// of its modules, which the times of its suites leave out (#9597). The wait
// depends on the files that ran beside it, so it is no measure of the file.
const cpuFile = process.env.ZUKHRUF_TEST_CPU;
if (process.env.NODE_TEST_CONTEXT !== undefined && cpuFile !== undefined) {
  delete process.env.ZUKHRUF_TEST_CPU;
  const inContainers: number[] = [];
  subscribe('testrig:container:usage', (message) => {
    if (
      typeof message === 'object' &&
      message !== null &&
      'cpuSeconds' in message &&
      typeof message.cpuSeconds === 'number'
    ) {
      inContainers.push(message.cpuSeconds);
    }
  });
  process.once('exit', () => {
    const wall = process.uptime() - waited / 1000;
    const stat = readFileSync('/proc/self/stat', 'utf8');
    // The second field is the name of the program in parentheses, which can
    // hold spaces; the third field starts after its closing one.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const ticks = fields
      .slice(14 - 3, 17 - 3 + 1)
      .reduce((sum, field) => sum + Number(field), 0);
    const cpu = inContainers.reduce(
      (sum, seconds) => sum + seconds,
      ticks / 100,
    );
    appendFileSync(
      cpuFile,
      `${JSON.stringify({ file: testFile, cpu, wall })}\n`,
    );
  });
}

const standIn = pathToFileURL(
  join(
    import.meta.dirname,
    '..',
    `concurrent-node-test${extname(import.meta.filename)}`,
  ),
).href;

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'node:test' && context.parentURL !== standIn) {
      return { url: standIn, shortCircuit: true };
    }
    return next(specifier, context);
  },
});
