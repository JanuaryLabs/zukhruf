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
