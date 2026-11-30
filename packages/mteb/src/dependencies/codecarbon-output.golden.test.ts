import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { test as parameterized } from '@zukhruf/parameterized-test';

import { type EmissionsData, FileOutput } from './codecarbon-output.ts';

// fixtures/codecarbon/file-output/expected.json holds the files that
// codecarbon 2.8.4's FileOutput with pandas 3.1.0 left in a folder after the
// steps of each case, or the error of the step that raised. generate.py makes
// it.
type Case = {
  readonly name: string;
  readonly files?: Readonly<Record<string, string>>;
  readonly steps: readonly (readonly ['append' | 'update', EmissionsData])[];
  readonly error?: 'IndexError' | 'InvalidIndexError';
  readonly message?: string;
  readonly result: Readonly<Record<string, string>>;
};

const expected: { readonly cases: readonly Case[] } = JSON.parse(
  readFileSync(
    new URL('fixtures/codecarbon/file-output/expected.json', import.meta.url),
    'utf8',
  ),
);

// The error of this port for each Python error.
const ERRORS = { IndexError: RangeError, InvalidIndexError: TypeError };

void parameterized.each(
  expected.cases.map((testCase) => [testCase.name, testCase] as const),
  ([name, testCase]) =>
    test(`${name}, as codecarbon 2.8.4 writes it`, async () => {
      await using folder = await new TemporaryFiles().directory(
        'mteb-codecarbon-output-',
      );
      for (const [file, text] of Object.entries(testCase.files ?? {}))
        await writeFile(join(folder.path, file), text);

      const run = async () => {
        for (const [mode, data] of testCase.steps)
          await new FileOutput('emissions.csv', folder.path, mode).out(data);
      };

      if (testCase.error === undefined) await run();
      else
        await assert.rejects(run, {
          name: ERRORS[testCase.error].name,
          message: testCase.message,
        });
      const files = Object.fromEntries(
        await Promise.all(
          (await readdir(folder.path))
            .toSorted()
            .map(
              async (file) =>
                [
                  file,
                  await readFile(join(folder.path, file), 'utf8'),
                ] as const,
            ),
        ),
      );
      assert.deepEqual(files, testCase.result);
    }),
);

test('a folder that does not exist throws', async () => {
  await using folder = await new TemporaryFiles().directory(
    'mteb-codecarbon-output-',
  );
  const missing = join(folder.path, 'missing');

  assert.throws(() => new FileOutput('emissions.csv', missing), {
    message: `Folder '${missing}' doesn't exist !`,
  });
});
