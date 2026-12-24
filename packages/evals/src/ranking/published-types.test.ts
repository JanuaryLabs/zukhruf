import assert from 'node:assert/strict';
import { symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command } from '@zukhruf/process';

const modules = join(import.meta.dirname, '../../../../node_modules');
const tsc = join(
  dirname(
    createRequire(import.meta.url).resolve('@typescript/native/package.json'),
  ),
  'bin',
  'tsc',
);

// A project that emits declarations writes the inferred type of each value it
// exports, and TypeScript refuses a type that it can name only through a file
// that no entry point exports (TS2883). The test target builds dist first, so
// the consumer reads the declarations that npm ships, and preserveSymlinks
// keeps them at their path in its node_modules, as in an installed copy.
void test('a consumer that emits declarations exports each measure with no type annotation', async () => {
  // Arrange
  await using consumer = await new TemporaryFiles().directory(
    'evals-published-types-',
    {
      files: {
        'package.json': '{ "type": "module" }\n',
        'measures.ts': `
          import {
            AveragePrecision,
            BinaryPreference,
            HitRate,
            InferredAveragePrecision,
            NormalizedDcg,
            RankedPrecision,
            RankedRecall,
            ReciprocalRank,
            Unjudged,
          } from '@zukhruf/evals/ranking';

          export const averagePrecision = new AveragePrecision();
          export const averagePrecisionAt5 = new AveragePrecision({ k: 5 });
          export const binaryPreference = new BinaryPreference();
          export const inferredAveragePrecision = new InferredAveragePrecision();
          export const reciprocalRank = new ReciprocalRank();
          export const others = [
            new HitRate({ k: 5 }),
            new NormalizedDcg({ k: 5 }),
            new RankedPrecision({ k: 5 }),
            new RankedRecall({ k: 5 }),
            new Unjudged({ k: 5 }),
          ];
        `,
        'tsconfig.json': JSON.stringify({
          compilerOptions: {
            target: 'ESNext',
            module: 'NodeNext',
            lib: ['ESNext'],
            types: ['node'],
            strict: true,
            skipLibCheck: true,
            preserveSymlinks: true,
            declaration: true,
            emitDeclarationOnly: true,
            outDir: 'out',
          },
          files: ['measures.ts'],
        }),
      },
    },
  );
  await symlink(modules, join(consumer.path, 'node_modules'));

  // Act
  const run = await new Command(
    process.execPath,
    [tsc, '--project', consumer.path, '--pretty', 'false'],
    { env: process.env, clock: globalThis, cwd: consumer.path },
  ).run();

  // Assert
  assert.deepEqual(
    { exitCode: run.exitCode, stdout: run.stdout, stderr: run.stderr },
    { exitCode: 0, stdout: '', stderr: '' },
  );
});
