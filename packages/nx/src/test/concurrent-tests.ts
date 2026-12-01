// `run.ts` loads this into the test process with `--import`, and Node passes
// it on to the process of each test file (ADR 0026). Every importer of
// `node:test` but the stand-in itself gets `concurrent-node-test`: ES modules,
// `require()` and TypeScript files alike.
import { registerHooks } from 'node:module';
import { extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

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
