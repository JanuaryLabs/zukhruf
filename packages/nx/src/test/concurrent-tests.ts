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
// It imports only node: modules. A test process resolves a package of the
// workspace to its dist, which a run where every project is affected may not
// have built yet.
import { once } from 'node:events';
import { registerHooks } from 'node:module';
import { connect } from 'node:net';
import { extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const holder = 'ZUKHRUF_TEST_PERMIT_HOLDER';
const run = process.env.ZUKHRUF_TEST_PERMITS;

// Node sets NODE_TEST_CONTEXT in the process of each test file, not in the
// process that starts them.
if (
  process.env.NODE_TEST_CONTEXT !== undefined &&
  process.env[holder] === undefined &&
  run !== undefined
) {
  const permit = connect({ path: run });
  await once(permit, 'connect');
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
  // The run ends after its files, so the pipe never keeps this process alive;
  // an error of a run that ended first changes nothing for the tests.
  permit.on('error', () => {});
  permit.unref();
  process.env[holder] = String(process.pid);
}

const standIn = pathToFileURL(
  join(
    import.meta.dirname,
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
