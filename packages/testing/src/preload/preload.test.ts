import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Command, ExitError } from '@zukhruf/process';

import { JsonObject } from '../testing/json-object.ts';
import { notInstalled } from './index.ts';

/**
 * A package that is not installed anywhere. Its error in the same child is
 * what Node.js throws for a missing package, so a test compares the error of
 * a hidden package with it.
 */
const missing = 'no-such-package-of-the-preload-test';

/**
 * Runs `code` as an ES module in a child process with the preloads, and gives
 * the object that `code` prints. `outcome(load)` in `code` gives the outcome
 * of a load: `'loaded'`, or the code and the message of its error.
 */
async function child(preloads: string[], code: string): Promise<unknown> {
  const run = await new Command(
    process.execPath,
    [
      ...preloads.flatMap((preload) => ['--import', preload]),
      '--input-type=module',
      '--eval',
      `
    const outcome = async (load) => {
      try {
        await load();
        return 'loaded';
      } catch (error) {
        return { code: error.code, message: error.message };
      }
    };
    ${code}
    `,
    ],
    { env: process.env, clock: globalThis },
  ).run();
  if (run.exitCode !== 0) throw new ExitError('the child', run);
  return JSON.parse(run.stdout);
}

test('an import of a hidden package fails as an import of a package that is not installed', async () => {
  const printed = new JsonObject(
    await child(
      [notInstalled('msw')],
      `console.log(JSON.stringify({
      hidden: await outcome(() => import('msw')),
      absent: await outcome(() => import('${missing}')),
    }));`,
    ),
  );

  const absent = printed.object('absent');
  assert.equal(absent.text('code'), 'ERR_MODULE_NOT_FOUND');
  assert.deepEqual(printed.value('hidden'), {
    code: 'ERR_MODULE_NOT_FOUND',
    message: absent.text('message').replace(`'${missing}'`, "'msw'"),
  });
});

test('an import of a subpath of a hidden package fails and names the package', async () => {
  const printed = new JsonObject(
    await child(
      [notInstalled('msw')],
      `console.log(JSON.stringify({
      hidden: await outcome(() => import('msw/node')),
      absent: await outcome(() => import('${missing}/node')),
    }));`,
    ),
  );

  const absent = printed.object('absent');
  assert.equal(absent.text('code'), 'ERR_MODULE_NOT_FOUND');
  assert.deepEqual(printed.value('hidden'), {
    code: 'ERR_MODULE_NOT_FOUND',
    message: absent.text('message').replace(`'${missing}'`, "'msw'"),
  });
});

test('a require of a hidden package fails as a require of a module that is not installed', async () => {
  // The first line only: Node.js adds a require stack, which a hook cannot know.
  const run = await new Command(
    process.execPath,
    [
      '--import',
      notInstalled('msw'),
      '--input-type=commonjs',
      '--eval',
      `
    const outcome = (load) => {
      try {
        load();
        return 'loaded';
      } catch (error) {
        return { code: error.code, line: error.message.split('\\n')[0] };
      }
    };
    console.log(JSON.stringify({
      hidden: outcome(() => require('msw/node')),
      absent: outcome(() => require('${missing}/node')),
    }));
    `,
    ],
    { env: process.env, clock: globalThis },
  ).run();
  if (run.exitCode !== 0) throw new ExitError('the child', run);
  const printed = JsonObject.parse(run.stdout);

  const absent = printed.object('absent');
  assert.equal(absent.text('code'), 'MODULE_NOT_FOUND');
  assert.deepEqual(printed.value('hidden'), {
    code: 'MODULE_NOT_FOUND',
    line: absent.text('line').replace(`'${missing}/node'`, "'msw/node'"),
  });
});

test('a package whose name starts with a hidden name still loads', async () => {
  // pg-pool does not import pg, so only the match of the name can stop it.
  const printed = new JsonObject(
    await child(
      [notInstalled('pg')],
      `console.log(JSON.stringify({
      pg: await outcome(() => import('pg')),
      pool: await outcome(() => import('pg-pool')),
    }));`,
    ),
  );

  assert.equal(printed.object('pg').text('code'), 'ERR_MODULE_NOT_FOUND');
  assert.equal(printed.value('pool'), 'loaded');
});

test('one preload hides each package that it names', async () => {
  const printed = new JsonObject(
    await child(
      [notInstalled('msw', 'pg')],
      `console.log(JSON.stringify({
      msw: await outcome(() => import('msw')),
      pg: await outcome(() => import('pg')),
    }));`,
    ),
  );

  assert.deepEqual(
    [printed.object('msw').text('code'), printed.object('pg').text('code')],
    ['ERR_MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND'],
  );
});

test('preloads compose: each hides its package, and a preload before them still resolves its own specifier', async () => {
  // A preload of the caller, before the others: it resolves a specifier of its own.
  const own = `data:text/javascript,${encodeURIComponent(`
    import { registerHooks } from 'node:module';
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier !== 'the-answer') return nextResolve(specifier, context);
        return { url: 'data:text/javascript,export default 42', shortCircuit: true };
      },
    });
  `)}`;

  const outcomes = await child(
    [own, notInstalled('msw'), notInstalled('pg')],
    `console.log(JSON.stringify({
      msw: (await outcome(() => import('msw'))).code,
      pg: (await outcome(() => import('pg'))).code,
      answer: (await import('the-answer')).default,
      semver: await outcome(() => import('semver')),
    }));`,
  );

  assert.deepEqual(outcomes, {
    msw: 'ERR_MODULE_NOT_FOUND',
    pg: 'ERR_MODULE_NOT_FOUND',
    answer: 42,
    semver: 'loaded',
  });
});

test('the preload works from NODE_OPTIONS', async () => {
  const run = await new Command(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
      const code = async (name) => {
        try {
          await import(name);
          return 'loaded';
        } catch (error) {
          return error.code;
        }
      };
      console.log(JSON.stringify([await code('msw'), await code('pg')]));
      `,
    ],
    {
      env: {
        ...process.env,
        NODE_OPTIONS: `--import=${notInstalled('msw', 'pg')}`,
      },
      clock: globalThis,
    },
  ).run();
  if (run.exitCode !== 0) throw new ExitError('the child', run);

  assert.deepEqual(JSON.parse(run.stdout), [
    'ERR_MODULE_NOT_FOUND',
    'ERR_MODULE_NOT_FOUND',
  ]);
});

test('the built area gives a preload that a consumer can use', async () => {
  // A consumer imports the build: its preload is the .js file next to it.
  const run = await new Command(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
    const { notInstalled } = await import('@zukhruf/testing/preload');
    process.stdout.write(notInstalled('msw'));
    `,
    ],
    { env: process.env, clock: globalThis },
  ).run();
  if (run.exitCode !== 0) throw new ExitError('the child', run);
  const preload = run.stdout;

  const printed = new JsonObject(
    await child(
      [preload],
      `console.log(JSON.stringify({ msw: await outcome(() => import('msw')) }));`,
    ),
  );

  assert.equal(printed.object('msw').text('code'), 'ERR_MODULE_NOT_FOUND');
});

// Compile-only: this function never runs.
function checkTypes() {
  // @ts-expect-error A preload hides at least one package.
  notInstalled();
}

test('the types refuse a preload that hides no package', () => {
  // The claim is the @ts-expect-error line above, which the typecheck target proves.
  assert.equal(typeof checkTypes, 'function');
});
