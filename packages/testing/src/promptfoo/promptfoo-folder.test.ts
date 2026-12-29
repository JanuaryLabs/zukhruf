import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';
import { ExitError } from '@zukhruf/process';

import { JsonObject } from '../testing/json-object.ts';
import { PromptfooFolder } from './index.ts';

test('a run that exits with a code other than 0 is an ExitError with the exit code and the stderr of promptfoo', async (t) => {
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: {},
  });

  await assert.rejects(
    folder.run(['eval', '-c', 'missing.ts'], { signal: t.signal }),
    (error: unknown) =>
      error instanceof ExitError &&
      error.end.exitCode === 1 &&
      error.stderr.includes('No configuration file found at missing.ts'),
  );
});

test('a folder under await using is removed also when a run in it throws an ExitError', async (t) => {
  const folder = await PromptfooFolder.create({
    environment: process.env,
    files: { 'promptfooconfig.ts': 'export default {};\n' },
  });
  assert.equal(await folder.read('promptfooconfig.ts'), 'export default {};\n');

  const failingScope = async () => {
    await using used = folder;
    await used.run(['eval', '-c', 'missing.ts'], { signal: t.signal });
  };
  await assert.rejects(failingScope, ExitError);

  await assert.rejects(folder.read('promptfooconfig.ts'), { code: 'ENOENT' });
});

test("the child's environment holds only a home and a promptfoo config directory in the folder, the switches of promptfoo and the caller's env, and the promptfoo database is in the folder", async (t) => {
  await using folder = await PromptfooFolder.create({
    // An environment of the test, so the keys do not depend on the NODE_OPTIONS of the test process.
    environment: {},
    files: {
      'promptfooconfig.ts': `export default {
  prompts: ['{{q}}'],
  providers: ['file://provider.ts'],
  tests: [{ vars: { q: 'a' } }],
};
`,
      'provider.ts': `import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export default class {
  id() {
    return 'provider';
  }
  async callApi() {
    writeFileSync('env.json', JSON.stringify({
      keys: Object.keys(process.env).sort(),
      home: process.env.HOME === process.cwd(),
      config: process.env.PROMPTFOO_CONFIG_DIR === join(process.cwd(), '.promptfoo'),
    }));
    return { output: 'a' };
  }
}
`,
    },
    env: { CALLER: 'c' },
  });

  await folder.run(['eval', '-c', 'promptfooconfig.ts', '--no-cache'], {
    signal: t.signal,
  });

  const seen = JsonObject.parse(await folder.read('env.json'));
  assert.deepEqual(
    {
      // macOS adds __CF_USER_TEXT_ENCODING to the environment of each process it starts.
      keys: seen
        .texts('keys')
        .filter((key) => key !== '__CF_USER_TEXT_ENCODING'),
      home: seen.value('home'),
      config: seen.value('config'),
    },
    {
      keys: [
        'CALLER',
        'HOME',
        'PROMPTFOO_CONFIG_DIR',
        'PROMPTFOO_DISABLE_SHARING',
        'PROMPTFOO_DISABLE_TELEMETRY',
        'PROMPTFOO_DISABLE_UPDATE',
        'PROMPTFOO_PASS_RATE_THRESHOLD',
      ],
      home: true,
      config: true,
    },
  );
  assert.ok(
    (await folder.read('.promptfoo/promptfoo.db')).startsWith(
      'SQLite format 3',
    ),
  );
});

test('of the environment that the folder is given, only NODE_OPTIONS reaches the child, with its value', async (t) => {
  await using folder = await PromptfooFolder.create({
    environment: {
      NODE_OPTIONS: '--no-deprecation',
      SECRET: 'a value of the test process',
    },
    files: {
      'promptfooconfig.ts': `export default {
  prompts: ['{{q}}'],
  providers: ['file://provider.ts'],
  tests: [{ vars: { q: 'a' } }],
};
`,
      'provider.ts': `import { writeFileSync } from 'node:fs';

export default class {
  id() {
    return 'provider';
  }
  async callApi() {
    writeFileSync('env.json', JSON.stringify({
      nodeOptions: process.env.NODE_OPTIONS ?? null,
      secret: process.env.SECRET ?? null,
    }));
    return { output: 'a' };
  }
}
`,
    },
  });

  await folder.run(['eval', '-c', 'promptfooconfig.ts', '--no-cache'], {
    signal: t.signal,
  });

  assert.deepEqual(JSON.parse(await folder.read('env.json')), {
    nodeOptions: '--no-deprecation',
    secret: null,
  });
});

// The failureReason of a row is promptfoo's ResultFailureReason: 1 an assertion failed.
test('an eval in which an assertion fails exits 0 and gives its rows', async (t) => {
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: {
      'promptfooconfig.ts': `export default {
  prompts: ['{{q}}'],
  providers: [{ id: 'echo' }],
  tests: [{ vars: { q: 'a' }, assert: [{ type: 'equals', value: 'b' }] }],
};
`,
    },
  });

  const summary = await folder.eval([], { signal: t.signal });

  assert.deepEqual(
    summary.results.map((result) => [
      result.vars['q'],
      result.success,
      result.failureReason,
      result.error,
    ]),
    [['a', false, 1, 'Expected output "a" to equal "b"']],
  );
});
