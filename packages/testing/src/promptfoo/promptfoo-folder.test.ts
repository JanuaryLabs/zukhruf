import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { findPackageJSON } from 'node:module';

import type { EvaluateSummaryV3 } from 'promptfoo';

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

void test.each<
  readonly [
    string,
    (folder: PromptfooFolder, signal: AbortSignal) => Promise<unknown>,
  ]
>(
  [
    ['run', (folder, signal) => folder.run(['--version'], { signal })],
    ['eval', (folder, signal) => folder.eval([], { signal })],
  ],
  ([method, call]) =>
    test(`${method} given an aborted signal rejects with its reason, as the run of a Command does`, async () => {
      const reason = new Error('the caller gave up');
      await using folder = await PromptfooFolder.create({
        environment: process.env,
        files: {
          'promptfooconfig.ts': `export default {
  prompts: ['{{q}}'],
  providers: [{ id: 'echo' }],
  tests: [{ vars: { q: 'a' } }],
};
`,
        },
      });

      await assert.rejects(
        call(folder, AbortSignal.abort(reason)),
        (error) => error === reason,
      );
    }),
);

test('create writes the files of the tree into the folder, and read gives each one', async () => {
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: { 'promptfooconfig.ts': 'export default {};\n', 'data/q.txt': 'a' },
  });

  assert.deepEqual(
    [await folder.read('promptfooconfig.ts'), await folder.read('data/q.txt')],
    ['export default {};\n', 'a'],
  );
});

test('run gives the end and the stdout of the command', async (t) => {
  const manifest = findPackageJSON('promptfoo', import.meta.url);
  if (manifest === undefined)
    throw new Error('promptfoo is a devDependency of the package');
  const version = JsonObject.parse(await readFile(manifest, 'utf8')).text(
    'version',
  );
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: {},
  });

  const completed = await folder.run(['--version'], { signal: t.signal });

  assert.deepEqual([completed.exitCode, completed.stdout.trim()], [0, version]);
});

test('the disposal of the folder removes it', async () => {
  const folder = await PromptfooFolder.create({
    environment: process.env,
    files: { 'promptfooconfig.ts': 'export default {};\n' },
  });
  assert.equal(await folder.read('promptfooconfig.ts'), 'export default {};\n');

  await folder[Symbol.asyncDispose]();

  await assert.rejects(folder.read('promptfooconfig.ts'), { code: 'ENOENT' });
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

test("the caller's node flags and env reach the child", async (t) => {
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: {
      'preload.mjs': "globalThis.preloaded = 'preloaded';\n",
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
    writeFileSync('seen.txt', \`\${Reflect.get(globalThis, 'preloaded')} \${process.env.CALLER}\`);
    return { output: 'a' };
  }
}
`,
    },
    env: { CALLER: 'c' },
    nodeFlags: ['--import', './preload.mjs'],
  });

  await folder.run(['eval', '-c', 'promptfooconfig.ts', '--no-cache'], {
    signal: t.signal,
  });

  assert.equal(await folder.read('seen.txt'), 'preloaded c');
});

test("the caller's env comes after the defaults, so a caller's value replaces a default", async (t) => {
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: {
      'promptfooconfig.ts': `export default {
  prompts: ['{{q}}'],
  providers: [{ id: 'echo' }],
  tests: [{ vars: { q: 'a' } }],
};
`,
    },
    env: { PROMPTFOO_CONFIG_DIR: 'own-config' },
  });

  await folder.run(['eval', '-c', 'promptfooconfig.ts', '--no-cache'], {
    signal: t.signal,
  });

  assert.ok(
    (await folder.read('own-config/promptfoo.db')).startsWith(
      'SQLite format 3',
    ),
  );
});

test("eval of a config whose assertions pass gives promptfoo's result rows", async (t) => {
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: {
      'promptfooconfig.ts': `export default {
  prompts: ['{{q}}'],
  providers: [{ id: 'echo' }],
  tests: [
    { vars: { q: 'a' }, assert: [{ type: 'equals', value: 'a' }] },
    { vars: { q: 'b' }, assert: [{ type: 'equals', value: 'b' }] },
  ],
};
`,
    },
  });

  const summary = await folder.eval([], { signal: t.signal });

  assert.deepEqual(
    summary.results
      .toSorted((a, b) => a.testIdx - b.testIdx)
      .map((row): unknown[] => [
        row.vars['q'],
        row.response?.output,
        row.success,
      ]),
    [
      ['a', 'a', true],
      ['b', 'b', true],
    ],
  );
});

test("eval passes the caller's arguments after its own flags", async (t) => {
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: {
      'promptfooconfig.ts': `export default {
  prompts: ['{{q}}'],
  providers: [{ id: 'echo' }],
  tests: [{ vars: { q: 'a' } }, { vars: { q: 'b' } }],
};
`,
    },
  });

  const summary = await folder.eval(['--repeat', '2'], { signal: t.signal });

  assert.deepEqual(
    summary.results.map((row) => JSON.stringify(row.vars['q'])).toSorted(),
    ['"a"', '"a"', '"b"', '"b"'],
  );
});

// The failureReason of a row is promptfoo's ResultFailureReason: 1 an assertion failed, 2 an error.
// The error of a row whose provider threw is the stack of the error, so the rows compare its first line.
void test.each(
  [
    {
      name: 'an assertion fails',
      provider: `{ id: 'echo' }`,
      files: {},
      assertion: `[{ type: 'equals', value: 'b' }]`,
      row: ['a', false, 1, 'Expected output "a" to equal "b"'],
    },
    {
      name: 'the provider returns an error',
      provider: `'file://provider.mjs'`,
      files: {
        'provider.mjs': `export default class {
  id() {
    return 'returns-an-error';
  }
  async callApi() {
    return { error: 'the provider failed' };
  }
}
`,
      },
      assertion: '[]',
      row: ['a', false, 2, 'the provider failed'],
    },
    {
      name: 'the provider throws',
      provider: `'file://provider.mjs'`,
      files: {
        'provider.mjs': `export default class {
  id() {
    return 'throws';
  }
  async callApi() {
    throw new Error('the provider threw');
  }
}
`,
      },
      assertion: '[]',
      row: ['a', false, 2, 'Error: the provider threw'],
    },
  ],
  ({ name, provider, files, assertion, row }) =>
    test(`an eval in which ${name} exits 0 and gives its rows`, async (t) => {
      await using folder = await PromptfooFolder.create({
        environment: process.env,
        files: {
          'promptfooconfig.ts': `export default {
  prompts: ['{{q}}'],
  providers: [${provider}],
  tests: [{ vars: { q: 'a' }, assert: ${assertion} }],
};
`,
          ...files,
        },
      });

      const summary = await folder.eval([], { signal: t.signal });

      assert.deepEqual(
        summary.results.map((result) => [
          result.vars['q'],
          result.success,
          result.failureReason,
          result.error?.split('\n')[0],
        ]),
        [row],
      );
    }),
);

test('a run of eval --retry-errors after eval in the same folder runs the error rows of that eval again', async (t) => {
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: {
      'promptfooconfig.ts': `export default {
  prompts: ['{{q}}'],
  providers: ['file://provider.mjs'],
  tests: [{ vars: { q: 'a' } }, { vars: { q: 'b' } }],
};
`,
      'provider.mjs': `import { appendFileSync, existsSync, writeFileSync } from 'node:fs';

export default class {
  id() {
    return 'fails-b-once';
  }
  async callApi(prompt) {
    appendFileSync(new URL('./calls.txt', import.meta.url), prompt + '\\n');
    const failed = new URL('./failed-b', import.meta.url);
    if (prompt === 'b' && !existsSync(failed)) {
      writeFileSync(failed, '');
      return { error: 'the first call of b fails' };
    }
    return { output: prompt };
  }
}
`,
    },
  });
  const first = await folder.eval([], { signal: t.signal });
  assert.equal(
    first.results.find((row) => row.vars['q'] === 'b')?.error,
    'the first call of b fails',
  );

  await folder.run(
    ['eval', '--retry-errors', '--no-cache', '--no-table', '--no-progress-bar'],
    { signal: t.signal },
  );
  await folder.run(['export', 'eval', 'latest', '--output', 'retried.json'], {
    signal: t.signal,
  });

  const retried = JsonObject.parse(await folder.read('retried.json'));
  assert.deepEqual(
    retried
      .object('results')
      .objects('results')
      .map((row) => ({
        q: row.object('vars').text('q'),
        success: row.value('success'),
      }))
      .toSorted((a, b) => a.q.localeCompare(b.q)),
    [
      { q: 'a', success: true },
      { q: 'b', success: true },
    ],
  );
  assert.deepEqual(
    (await folder.read('calls.txt')).trimEnd().split('\n').toSorted(),
    ['a', 'b', 'b'],
  );
});

test('a run of export writes the file of the eval, and read gives it', async (t) => {
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: {
      'promptfooconfig.ts': `export default {
  prompts: ['{{q}}'],
  providers: [{ id: 'echo' }],
  tests: [{ vars: { q: 'a' } }],
};
`,
    },
  });
  await folder.eval([], { signal: t.signal });

  await folder.run(['export', 'eval', 'latest', '--output', 'exported.json'], {
    signal: t.signal,
  });

  const exported = JsonObject.parse(await folder.read('exported.json'));
  assert.deepEqual(
    exported
      .object('results')
      .objects('results')
      .map((row) => [
        row.object('vars').text('q'),
        row.object('response').text('output'),
      ]),
    [['a', 'a']],
  );
});

test("eval gives promptfoo's own summary of the run, so its rows have promptfoo's types", () => {
  // typecheck proves this test: an @ts-expect-error that has no error fails it.
  type Summary = Awaited<ReturnType<PromptfooFolder['eval']>>;
  const own: [Summary] extends [EvaluateSummaryV3] ? true : false = true;
  const illegal = [
    // @ts-expect-error The success of a row is a boolean.
    (summary: Summary): string | undefined => summary.results[0]?.success,
  ];

  assert.deepEqual([own, illegal.length], [true, 1]);
});
